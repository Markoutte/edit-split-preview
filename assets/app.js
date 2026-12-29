/* ESP — renderer / editor frontend.
 * Runs inside WebKit2GTK on Linux and WKWebView on macOS. The native shell owns
 * files, dialogs and the window and talks to this page over the bridge.
 */
'use strict';

/* ------------------------------------------------------------------ *
 * Native bridge
 * ------------------------------------------------------------------ */
const native = {
  send(type, data) {
    const message = Object.assign({ type }, data || {});
    // WebView2 (Windows) exposes postMessage; WKWebView/WebKitGTK use the
    // script message handler. Both carry the same JSON object.
    const webview = window.chrome && window.chrome.webview;
    if (webview && typeof webview.postMessage === 'function') {
      webview.postMessage(message);
      return;
    }
    const handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.bridge) {
      handlers.bridge.postMessage(message);
    }
  },
};

// <base> changes to the open document's folder, so asset URLs must be absolute.
const ASSET_BASE = new URL(
  '.',
  (document.currentScript && document.currentScript.src) || document.baseURI
).href;

const STORE = {
  theme: 'mdview.theme',
  themeMode: 'mdview.themeMode',
  mode: 'mdview.mode',
  split: 'mdview.split',
  zoom: 'mdview.zoom',
  csv: 'mdview.csv',
  todo: 'mdview.todo',
  autosave: 'mdview.autosave',
  codeWrap: 'mdview.codeWrap',
  codeWhitespace: 'mdview.codeWhitespace',
  projectSidebar: 'mdview.projectSidebar',
  tabsHidden: 'mdview.tabsHidden',
  editorFontFamily: 'mdview.editorFontFamily',
  editorFontSize: 'mdview.editorFontSize',
  previewFontFamily: 'mdview.previewFontFamily',
  previewFontSize: 'mdview.previewFontSize',
  binaryBuffer: 'mdview.binaryBuffer',
  jqFilter: 'mdview.jqFilter',
  language: 'mdview.language',
};

// Autosave waits for this quiet period after the last edit before writing.
const AUTOSAVE_DELAY = 1000;

// Source code and plain text share the line-numbered code editor.
function isCodeViewKind(kind) {
  return kind === 'code' || kind === 'text';
}

function isReaderKind(kind) {
  return kind === 'pdf' || kind === 'epub' || kind === 'cbz';
}

const nativePending = new Map();
let nativeRequestSeq = 0;

// Request/response counterpart for the bidirectional native bridge. The
// backend echoes the numeric `request` id through footnoteResult.
function nativeRequest(type, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = ++nativeRequestSeq;
    const timer = setTimeout(() => {
      nativePending.delete(request);
      reject(new Error('The native request timed out'));
    }, timeoutMs || 20000);
    nativePending.set(request, { resolve, reject, timer });
    native.send(type, Object.assign({}, payload || {}, { request }));
  });
}

function settleNativeRequest(payload) {
  const data = payload || {};
  const request = Number(data.request);
  const pending = nativePending.get(request);
  if (!pending) return false;
  clearTimeout(pending.timer);
  nativePending.delete(request);
  if (data.ok === false) {
    pending.reject(new Error(String(data.error || 'The request failed')));
  } else {
    pending.resolve(data);
  }
  return true;
}

const CSV_DEFAULTS = Object.freeze({
  delimiter: 'auto',
  quote: '"',
  header: true,
  trim: false,
  skipEmpty: true,
  rowNumbers: true,
  wrap: true,
});

const CSV_MAX_ROWS = 2000;
const CSV_MAX_COLS = 200;
const TODO_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TODO_DEFAULTS = Object.freeze({
  filter: 'open',
  sort: 'file',
});
const TODO_DATE_KEYS = new Set([
  'due',
  'start',
  'end',
  'scheduled',
  'defer',
  'remind',
  'created',
  'completed',
]);
const CSV_NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const CSV_ISO_DATE_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ](\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const CSV_ALT_DATE_RE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:[T ](\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const CSV_NAMED_DATE_MDY_RE = /^([A-Za-z]{3,9})[\s.,-]+(\d{1,2})(?:st|nd|rd|th)?[\s.,-]+(\d{4})(?:[T ](\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const CSV_NAMED_DATE_DMY_RE = /^(\d{1,2})(?:st|nd|rd|th)?[\s.,-]+([A-Za-z]{3,9})[\s.,-]+(\d{4})(?:[T ](\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;
const CSV_MONTH_NAMES = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function stored(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch (e) {
    return fallback;
  }
}

function store(key, value) {
  try { localStorage.setItem(key, String(value)); } catch (e) {}
}

const THEME_MODES = ['system', 'light', 'dark'];

function currentThemeMode() {
  const mode = stored(STORE.themeMode, 'system');
  return THEME_MODES.includes(mode) ? mode : 'system';
}

// Older profiles stored only the applied theme. Start them in system mode so
// OS appearance changes are honoured again; the old key is no longer used.
function adoptThemeMode() {
  const mode = stored(STORE.themeMode, null);
  if (THEME_MODES.includes(mode)) return mode;
  try { localStorage.removeItem(STORE.theme); } catch (e) {}
  store(STORE.themeMode, 'system');
  return 'system';
}

function setThemeMode(mode) {
  const next = THEME_MODES.includes(mode) ? mode : 'system';
  store(STORE.themeMode, next);
  try { localStorage.removeItem(STORE.theme); } catch (e) {}
  applyTheme(next === 'system' ? state.systemTheme : next, { persist: false });
}

// The macOS shell draws its chrome as a translucent overlay. Reserve its
// height inside the scroll content so the first line starts below it, while
// later lines can scroll underneath it.
function applyTopInset(value) {
  const inset = Number(value);
  const clamped = Number.isFinite(inset) ? Math.max(0, Math.min(240, inset)) : 0;
  document.documentElement.style.setProperty('--mdv-top-inset', clamped + 'px');
  document.documentElement.style.setProperty('--mdv-header-inset', clamped + 'px');
  if (editor) {
    window.requestAnimationFrame(() => editor.refresh());
  }
}

/* ------------------------------------------------------------------ *
 * Platform labels
 * ------------------------------------------------------------------ */
// The native shell reports its platform in window.mdtool.init({platform}).
function isMacPlatform() {
  return document.documentElement.dataset.platform === 'mac';
}

function isWindowsPlatform() {
  return document.documentElement.dataset.platform === 'windows';
}

function isLinuxPlatform() {
  return document.documentElement.dataset.platform === 'linux';
}

function modLabel() {
  return isMacPlatform() ? '⌘' : 'Ctrl';
}

/* ------------------------------------------------------------------ *
 * Windows chrome (header, tab strip, window controls)
 * ------------------------------------------------------------------ */
// On Windows the native window has no title bar. The page draws the chrome and
// the shared document model pushes its state here, so content can scroll under
// the translucent header.
const chromeState = {
  tabs: [],
  active: 0,
  mode: 'split',
  kind: 'markdown',
  image: false,
  hasDoc: false,
  hasPath: false,
  maximized: false,
  tabsHidden: stored(STORE.tabsHidden, '0') === '1',
};
let chromeBound = false;

function chromeElement(id) {
  return document.getElementById(id);
}

// A single document keeps the simple one-pane layout; the tab strip (and its
// status-bar toggle) appear only when a second tab is opened.
function hasTabStrip() {
  return chromeState.tabs.length > 1;
}

function modeCommand(mode) {
  if (mode === 'edit') return 12;
  if (mode === 'preview') return 14;
  return 13;
}

// Rebuild the tab strip only when its content changed; rebuilding on every
// state push would drop focus and scroll position.
function renderChromeTabs() {
  const host = chromeElement('chrome-tabs');
  const panel = document.getElementById('tabs-panel');
  if (!host) return;

  const hasTabs = hasTabStrip();
  const visible = hasTabs && !chromeState.tabsHidden;
  if (panel) {
    panel.hidden = !hasTabs;
    panel.classList.toggle('collapsed', !visible);
    panel.setAttribute('aria-hidden', String(!visible));
  }
  host.hidden = !hasTabs;
  if (!hasTabs) {
    host.textContent = '';
    host.dataset.signature = '';
    return;
  }

  const signature =
    chromeState.tabs
      .map((tab) => `${tab.id}:${tab.title}:${tab.dirty ? 1 : 0}:${tab.pinned ? 1 : 0}`)
      .join('|') +
    '#' +
    chromeState.active;
  if (host.dataset.signature !== signature) {
    host.dataset.signature = signature;
    host.textContent = '';
    buildChromeTabs(host);
  }
  if (visible) {
    const active = host.querySelector('.chrome-tab[aria-selected="true"]');
    if (active && active.scrollIntoView) {
      active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

function buildChromeTabs(host) {
  let sawPinned = false;
  let dividerAdded = false;
  for (const tab of chromeState.tabs) {
    if (tab.pinned) {
      sawPinned = true;
    } else if (sawPinned && !dividerAdded) {
      dividerAdded = true;
      const divider = document.createElement('div');
      divider.className = 'chrome-tabs-divider';
      divider.setAttribute('role', 'separator');
      divider.setAttribute('aria-orientation', 'horizontal');
      host.appendChild(divider);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chrome-tab';
    button.dataset.tab = String(tab.id);
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tab.id === chromeState.active));
    button.dataset.pinned = tab.pinned ? '1' : '0';
    button.draggable = true;
    button.classList.toggle('pinned', tab.pinned === true);
    button.title = tab.pinned
      ? `Pinned${tab.tooltip ? ' — ' + tab.tooltip : ''}`
      : tab.tooltip || tab.title;

    const title = document.createElement('span');
    title.className = 'chrome-tab-title';
    title.textContent = (tab.dirty ? '• ' : '') + tab.title;
    button.appendChild(title);

    const pin = document.createElement('span');
    pin.className = 'chrome-tab-pin';
    pin.setAttribute('role', 'button');
    pin.setAttribute('aria-label', tab.pinned ? `Unpin ${tab.title}` : `Pin ${tab.title}`);
    pin.title = tab.pinned ? 'Unpin tab' : 'Pin tab';
    pin.innerHTML =
      '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 1.5h3l-.5 2.8 1.5 1.5-.2.7H3.7l-.2-.7 1.5-1.5z"/><path d="M6 6.5V11"/></svg>';
    button.appendChild(pin);

    const close = document.createElement('span');
    close.className = 'chrome-tab-close';
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', `Close ${tab.title}`);
    close.innerHTML =
      '<svg viewBox="0 0 8 8" aria-hidden="true"><path d="m1.6 1.6 4.8 4.8M6.4 1.6 1.6 6.4"/></svg>';
    button.appendChild(close);
    host.appendChild(button);
  }
}

function renderChrome() {
  const chrome = chromeElement('chrome');
  if (!chrome) return;
  chrome.hidden = false;
  chrome.classList.toggle('chrome-maximized', chromeState.maximized);
  chrome.classList.toggle('chrome-solid', chromeState.kind === 'csv');
  document.body.classList.toggle('chrome-maximized', chromeState.maximized);

  const mode = chromeElement('chrome-mode');
  if (mode) {
    mode.hidden =
      !chromeState.hasDoc ||
      ((isCodeViewKind(chromeState.kind) || chromeState.kind === 'binary') &&
        !chromeState.image);
  }
  document.querySelectorAll('.chrome-mode-btn').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.mode === chromeState.mode));
    button.disabled = !chromeState.hasDoc;
  });

  const save = chromeElement('chrome-save');
  if (save) save.disabled = !chromeState.hasDoc || chromeState.kind === 'binary';
  if (!state.sidebarOnly) {
    updateSidebarSaveButton(chromeState.hasDoc && chromeState.kind !== 'binary');
  }

  const toggle = chromeElement('chrome-tabs-toggle');
  if (toggle) {
    toggle.hidden = !hasTabStrip();
    const shown = !chromeState.tabsHidden;
    toggle.setAttribute('aria-pressed', String(shown));
    const label = shown ? 'Hide tabs' : 'Show tabs';
    toggle.title = label;
    toggle.setAttribute('aria-label', label);
  }

  renderChromeTabs();
}

function applyChromeState(data) {
  chromeState.tabs = Array.isArray(data.tabs) ? data.tabs : [];
  chromeState.active = Number(data.active) || 0;
  chromeState.mode = ['edit', 'split', 'preview'].includes(data.mode) ? data.mode : 'split';
  chromeState.kind = data.kind || 'markdown';
  chromeState.image = data.image === true;
  chromeState.hasDoc = data.hasDoc === true;
  chromeState.hasPath = data.hasPath === true;
  chromeState.maximized = data.maximized === true;
  if (Number.isFinite(Number(data.inset))) applyTopInset(Number(data.inset));
  renderChrome();
  updateWindowResizeHandles();
}

/* Drag reordering and pinning for page-drawn tab strips (Windows chrome and
 * project tabs). Pinned tabs form a group at the front of the strip: drags
 * inside a group reorder it, and drops across the boundary are clamped. */
let stripTabDrag = null;

function stripTabSelectorForKind(kind) {
  return kind === 'project' ? '.project-tab' : '.chrome-tab';
}

function stripTabHostForKind(kind) {
  return kind === 'project' ? dom.projectTabs : chromeElement('chrome-tabs');
}

function stripTabItems(host, kind) {
  if (!host) return [];
  return Array.from(host.querySelectorAll(stripTabSelectorForKind(kind)));
}

function clearStripTabDropMarkers(host) {
  if (!host) return;
  host
    .querySelectorAll('.drop-before, .drop-after')
    .forEach((item) => item.classList.remove('drop-before', 'drop-after'));
}

function stripTabDropIndex(host, kind, dragged, point) {
  const tabs = stripTabItems(host, kind);
  const remaining = tabs.filter((item) => item !== dragged);
  const pinned = dragged && dragged.dataset.pinned === '1';
  const vertical = kind !== 'project';
  let slot = remaining.length;
  for (let index = 0; index < remaining.length; index++) {
    const rect = remaining[index].getBoundingClientRect();
    const middle = vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    if (point < middle) {
      slot = index;
      break;
    }
  }
  const pinnedCount = tabs.filter((item) => item.dataset.pinned === '1').length;
  const min = pinned ? 0 : pinnedCount;
  const max = pinned ? Math.max(0, pinnedCount - 1) : Math.max(min, tabs.length - 1);
  slot = Math.max(min, Math.min(max, slot));
  return { tabs, remaining, index: slot };
}

function updateStripTabDropMarker(event, kind) {
  if (!stripTabDrag || stripTabDrag.kind !== kind) return;
  const host = stripTabHostForKind(kind);
  if (!host) return;
  const point = kind === 'project' ? event.clientX : event.clientY;
  const result = stripTabDropIndex(host, kind, stripTabDrag.element, point);
  clearStripTabDropMarkers(host);
  const before = result.remaining[result.index];
  if (before) {
    before.classList.add('drop-before');
  } else if (result.remaining.length) {
    result.remaining[result.remaining.length - 1].classList.add('drop-after');
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
}

function stripTabDragStart(event, kind, element) {
  if (event.target.closest('.chrome-tab-close, .chrome-tab-pin, .project-tab-close')) {
    event.preventDefault();
    return;
  }
  const host = stripTabHostForKind(kind);
  if (!host) return;
  clearStripTabDropMarkers(host);
  stripTabDrag = {
    kind,
    host,
    element,
    tab: Number(element.dataset.tab),
  };
  element.classList.add('is-dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(element.dataset.tab || ''));
  }
}

function stripTabDragEnd() {
  if (stripTabDrag && stripTabDrag.host) {
    clearStripTabDropMarkers(stripTabDrag.host);
    if (stripTabDrag.element) stripTabDrag.element.classList.remove('is-dragging');
  }
  stripTabDrag = null;
}

function stripTabDrop(event, kind) {
  if (!stripTabDrag || stripTabDrag.kind !== kind) return;
  const host = stripTabHostForKind(kind);
  if (!host) return;
  event.preventDefault();
  const point = kind === 'project' ? event.clientX : event.clientY;
  const result = stripTabDropIndex(host, kind, stripTabDrag.element, point);
  const source = result.tabs.indexOf(stripTabDrag.element);
  const tab = stripTabDrag.tab;
  const index = result.index;
  clearStripTabDropMarkers(host);
  if (source !== -1 && index !== source) {
    native.send('move-tab', { tab, index });
  }
}

function stripTabContextMenu(event, kind) {
  const tab = event.target.closest(stripTabSelectorForKind(kind));
  if (!tab) return;
  event.preventDefault();
  const pinned = tab.dataset.pinned === '1';
  native.send('set-tab-pinned', { tab: Number(tab.dataset.tab), pinned: !pinned });
}

function bindStripTabDrag(host, kind) {
  if (!host) return;
  host.addEventListener('dragstart', (event) => {
    const tab = event.target.closest(stripTabSelectorForKind(kind));
    if (!tab) return;
    stripTabDragStart(event, kind, tab);
  });
  host.addEventListener('dragover', (event) => updateStripTabDropMarker(event, kind));
  host.addEventListener('drop', (event) => stripTabDrop(event, kind));
  host.addEventListener('dragend', () => stripTabDragEnd());
  host.addEventListener('contextmenu', (event) => stripTabContextMenu(event, kind));
}

function setupChrome() {
  const chrome = chromeElement('chrome');
  if (!chrome || chromeBound) return;
  chromeBound = true;

  const tabsToggle = chromeElement('chrome-tabs-toggle');
  if (tabsToggle) {
    tabsToggle.addEventListener('click', () => {
      chromeState.tabsHidden = !chromeState.tabsHidden;
      store(STORE.tabsHidden, chromeState.tabsHidden ? '1' : '0');
      renderChrome();
    });
  }

  chrome.addEventListener('click', (event) => {
    const modeButton = event.target.closest('.chrome-mode-btn');
    if (modeButton) {
      native.send('command', { command: modeCommand(modeButton.dataset.mode) });
      return;
    }
    const menuButton = event.target.closest('[data-menu]');
    if (menuButton) {
      const rect = menuButton.getBoundingClientRect();
      native.send('window', {
        action: 'menu',
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.bottom),
        screenX: event.screenX,
        screenY: event.screenY,
      });
      return;
    }
    const commandButton = event.target.closest('[data-command]');
    if (commandButton) {
      native.send('command', { command: Number(commandButton.dataset.command) });
      return;
    }
    const windowButton = event.target.closest('[data-window]');
    if (windowButton) {
      native.send('window', { action: windowButton.dataset.window });
    }
  });

  // Dragging the window is a native move loop started by the shell. Empty
  // header space and the tab strip are draggable; controls and tabs are not.
  // Delay the native move until the pointer actually moves so a double-click
  // on the titlebar can still toggle maximize.
  const interactive = 'button, [role="button"], .chrome-tab, .chrome-mode, input';
  let chromeDrag = null;
  chrome.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest(interactive)) return;
    if (!event.target.closest('.chrome-row')) return;
    if (isMacPlatform()) {
      event.preventDefault();
      native.send('window', {
        action: 'drag',
        button: event.button,
        screenX: event.screenX,
        screenY: event.screenY,
      });
      return;
    }
    chromeDrag = { button: event.button, x: event.screenX, y: event.screenY };
  });
  window.addEventListener('mousemove', (event) => {
    if (!chromeDrag) return;
    if ((event.buttons & 1) === 0) {
      chromeDrag = null;
      return;
    }
    if (
      Math.abs(event.screenX - chromeDrag.x) < 4 &&
      Math.abs(event.screenY - chromeDrag.y) < 4
    ) {
      return;
    }
    const drag = chromeDrag;
    chromeDrag = null;
    event.preventDefault();
    native.send('window', {
      action: 'drag',
      button: drag.button,
      screenX: event.screenX,
      screenY: event.screenY,
    });
  });
  window.addEventListener('mouseup', () => {
    chromeDrag = null;
  });

  chrome.addEventListener('dblclick', (event) => {
    if (event.target.closest(interactive)) return;
    if (!event.target.closest('.chrome-row')) return;
    event.preventDefault();
    native.send('window', { action: 'toggle-maximize' });
  });

  const tabs = chromeElement('chrome-tabs');
  if (tabs) {
    tabs.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const close = event.target.closest('.chrome-tab-close');
      const pin = event.target.closest('.chrome-tab-pin');
      const tab = event.target.closest('.chrome-tab');
      if (!tab) return;
      if (close) {
        event.preventDefault();
        event.stopPropagation();
        native.send('close-tab', { tab: Number(tab.dataset.tab) });
        return;
      }
      if (pin) {
        event.preventDefault();
        event.stopPropagation();
        native.send('set-tab-pinned', {
          tab: Number(tab.dataset.tab),
          pinned: tab.dataset.pinned !== '1',
        });
      }
    });
    tabs.addEventListener('click', (event) => {
      if (event.target.closest('.chrome-tab-close, .chrome-tab-pin')) return;
      const tab = event.target.closest('.chrome-tab');
      if (!tab) return;
      native.send('select-tab', { tab: Number(tab.dataset.tab) });
    });
    tabs.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      const tab = event.target.closest('.chrome-tab');
      if (!tab) return;
      event.preventDefault();
      native.send('close-tab', { tab: Number(tab.dataset.tab) });
    });
    tabs.addEventListener(
      'wheel',
      (event) => {
        if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
        if (tabs.scrollHeight > tabs.clientHeight) {
          tabs.scrollTop += event.deltaY;
        } else {
          tabs.scrollLeft += event.deltaY;
        }
        event.preventDefault();
      },
      { passive: false }
    );
    bindStripTabDrag(tabs, 'chrome');
  }

  renderChrome();
}

/* Windows resize fallback ------------------------------------------- */
// WebView2 fills the client area and consumes edge mousedowns, so the native
// non-client resize strip is only a few pixels wide. These transparent handles
// extend the resize zone into the visible page area.
let windowResizeBound = false;

function setupWindowResize() {
  if (windowResizeBound || !(isWindowsPlatform() || isLinuxPlatform())) return;
  windowResizeBound = true;
  const host = document.createElement('div');
  host.id = 'window-resize-edges';
  const edges = [
    ['left', 'resize-left'],
    ['right', 'resize-right'],
    ['bottom', 'resize-bottom'],
    ['bottom-left', 'resize-bottom-left'],
    ['bottom-right', 'resize-bottom-right'],
  ];
  edges.forEach(([edge, action]) => {
    const handle = document.createElement('div');
    handle.className = 'window-resize-handle window-resize-' + edge;
    handle.setAttribute('aria-hidden', 'true');
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      native.send('window', {
        action,
        button: event.button,
        screenX: event.screenX,
        screenY: event.screenY,
      });
    });
    host.appendChild(handle);
  });
  document.body.appendChild(host);
  updateWindowResizeHandles();
}

function updateWindowResizeHandles() {
  const host = document.getElementById('window-resize-edges');
  const maximized = !!chromeState.maximized;
  if (host) host.hidden = maximized;
  document.body.classList.toggle('window-maximized', maximized);
  if (!host) return;
  const sidebarOnly = state.sidebarOnly === true;
  const nativeDoc = state.nativeSidebar === true && !sidebarOnly;
  const sidebarOpen = state.nativeSidebar === true && state.projectOpen !== false;
  const left = host.querySelector('.window-resize-left');
  const right = host.querySelector('.window-resize-right');
  const bottomLeft = host.querySelector('.window-resize-bottom-left');
  const bottomRight = host.querySelector('.window-resize-bottom-right');
  // Internal sidebar/document boundaries must not behave like window edges.
  if (left) left.hidden = nativeDoc && sidebarOpen;
  if (bottomLeft) bottomLeft.hidden = nativeDoc && sidebarOpen;
  if (right) right.hidden = sidebarOnly;
  if (bottomRight) bottomRight.hidden = sidebarOnly;
}

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */
const state = {
  theme: 'light',
  systemTheme: 'light',
  mode: 'split',
  split: 50,
  zoom: 1,
  hasDoc: false,
  dirty: false,
  autosave: true,
  editorFontFamily: '',
  editorFontSize: 14,
  previewFontFamily: '',
  previewFontSize: 16,
  docPath: null,
  draftPath: null,
  docName: 'Untitled',
  baseHref: '',
  cwdHref: '',
  savedText: '',
  pendingSave: null,
  rev: 0,
  renderToken: 0,
  taskMap: [],
  taskFocus: null,
  kind: 'markdown',
  codeLanguage: 'text',
  codeEncoding: 'utf-8',
  codeWrap: false,
  codeWhitespace: false,
  modeBeforeCode: null,
  project: null,
  workspace: false,
  sidebarOnly: false,
  showSidebar: true,
  splitSidebar: false,
  nativeSidebar: false,
  roots: [],
  workspaceFiles: [],
  workspaceActive: 0,
  workspaceActivePath: null,
  workspaceCollapsed: new Set(),
  workspaceTocs: new Map(),
  workspaceTocSignatures: new Map(),
  workspaceTocCollapsed: new Set(),
  pendingWorkspaceToc: null,
  pendingPreviewHeading: null,
  sidebarAnimating: false,
  pendingResizeRefresh: false,
  workspaceRootSignature: '',
  recents: [],
  projectOpen: true,
  projectSeq: 0,
  projectDirRequests: new Map(),
  projectTabs: [],
  projectActive: 0,
  jqRequest: 0,
  jqFilter: '.',
  binary: null,
  binaryRequest: 0,
  binaryObserver: null,
  binaryDom: null,
  binaryTopOffset: 0,
  binaryBufferMB: 200,
  binaryLoading: false,
  binaryTimer: null,
  binaryMatch: null,
  binarySearchRequest: 0,
  binarySearch: null,
  binarySearchStatus: null,
  binarySearchQuery: '',
  binarySearchMode: 'text',
  binarySelection: null,
  binaryEditRequest: 0,
  binaryEditPending: null,
  image: null,
  imageSize: null,
  imageError: '',
  previewSearch: null,
  previewSearchTimer: null,
  editorSearch: null,
  editorSearchTimer: null,
  editorSearchRefreshTimer: null,
  focusPane: 'editor',
  docProjectRoot: '',
  breadcrumbMenuOpen: false,
  breadcrumbFolder: null,
  csvSettings: null,
  csvStats: null,
  csvSort: null,
  csvFilters: {},
  csvFiltersVisible: false,
  csvActiveColumn: null,
  pendingCsvFilterFocus: null,
  csvColumns: [],
  chartX: 'row',
  todoSettings: null,
  todoEntries: [],
  todoDom: null,
  todoDraft: '',
  todoQuery: '',
  todoSuppressRender: false,
  todoFocusLine: null,
  todoCollapsed: new Set(),
  mermaidTheme: null,
  resetScroll: true,
  pendingPreviewScroll: null,
  pendingDocLoad: null,
  /// Second file shown below the main editor on HTML pages.
  companion: null,
  /// Opt-in execution of page and companion scripts in the HTML preview.
  runScripts: false,
  /// Per-document footnotes (text-viewer compatible document comments).
  footnotes: [],
  footnoteKey: null,
  footnotePanelOpen: false,
  footnoteEditor: null,
  footnoteAudioCache: new Map(),
  footnoteRecorder: null,
  footnotePopupId: null,
  footnoteLoadedFor: null,
  /// Read-only PDF/EPUB/CBZ viewer state.
  reader: null,
  readerSequence: 0,
  /// Code navigation (outline, imports, go to definition).
  codePanelOpen: false,
  codePanelTab: 'outline',
  codePanelFilter: '',
  codeNavIndex: null,
  codeNavKey: '',
  codeNavLanguage: '',
  codeNavLoading: false,
  codeNavError: '',
  codeNavSeq: 0,
  codeNavResolving: false,
  pendingCodeReveal: null,
};

let editor = null;
let companionEditor = null;
let bootRevealTimer = null;
const dom = {};

/* Loaders ----------------------------------------------------------- */
const loadedScripts = new Map();
function loadScript(src) {
  if (loadedScripts.has(src)) return loadedScripts.get(src);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loadedScripts.delete(src); reject(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  });
  loadedScripts.set(src, p);
  return p;
}
function loadStyle(href) {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = () => resolve(link);
    link.onerror = () => reject(new Error('Could not load ' + href));
    document.head.appendChild(link);
  });
}

async function ensureMarkdownLibs() {
  if (!window.marked) {
    await loadScript(ASSET_BASE + 'vendor/marked.min.js');
    window.marked.setOptions({ gfm: true, breaks: false });
  }
  await ensurePurify();
}

async function ensurePurify() {
  if (!window.DOMPurify) await loadScript(ASSET_BASE + 'vendor/purify.min.js');
  installPurifyHooks();
}

let vizInstancePromise = null;
async function ensureViz() {
  await ensurePurify();
  if (!window.Viz) await loadScript(ASSET_BASE + 'vendor/viz/viz-global.js');
  if (!window.Viz) throw new Error('Graphviz renderer could not be loaded');
  if (!vizInstancePromise) {
    vizInstancePromise = window.Viz.instance().catch((error) => {
      vizInstancePromise = null;
      throw error;
    });
  }
  return vizInstancePromise;
}

let katexStylePromise = null;
async function ensureKatex() {
  if (!window.katex) {
    katexStylePromise = katexStylePromise || loadStyle(ASSET_BASE + 'vendor/katex/katex.min.css');
    await katexStylePromise;
    await loadScript(ASSET_BASE + 'vendor/katex/katex.min.js');
  }
}

async function ensureHljs() {
  // Both highlight.js themes are always loaded, scoped by html[data-theme]
  // (vendor/hljs/themes.css). Token colors therefore can never fall out of
  // sync with the app theme or show light text on a light background while a
  // swapped stylesheet is loading.
  if (!window.hljs) await loadScript(ASSET_BASE + 'vendor/hljs/highlight.min.js');
}

async function ensureMermaid() {
  if (!window.mermaid) await loadScript(ASSET_BASE + 'vendor/mermaid.min.js');
  if (state.mermaidTheme !== state.theme) {
    window.mermaid.initialize({
      startOnLoad: false,
      theme: state.theme === 'dark' ? 'dark' : 'neutral',
      securityLevel: 'strict',
      fontFamily: getComputedStyle(document.body).fontFamily,
      flowchart: { useMaxWidth: true, htmlLabels: true },
      sequence: { useMaxWidth: true },
      gantt: { useMaxWidth: true },
      journey: { useMaxWidth: true },
      class: { useMaxWidth: true },
    });
    state.mermaidTheme = state.theme;
  }
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function formatCount(n) {
  return n.toLocaleString('en-US');
}

function showToast(text, kind, timeout) {
  if (!dom.toastHost) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = text;
  dom.toastHost.appendChild(el);
  const life = timeout == null ? 2600 : timeout;
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  }, life);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) {}
  ta.remove();
  return ok;
}

/* ------------------------------------------------------------------ *
 * Math extraction (before Markdown parsing)
 * ------------------------------------------------------------------ */
function placeholder(tex, display, chunks) {
  const idx = chunks.push({ tex, display: !!display }) - 1;
  const cls = 'math-tex' + (display ? ' math-display' : '');
  return `<span class="${cls}" data-math-index="${idx}">${escapeHtml(tex)}</span>`;
}

function findUnescaped(text, needle, start) {
  let idx = text.indexOf(needle, start);
  while (idx !== -1) {
    let slashes = 0;
    let j = idx - 1;
    while (j >= 0 && text[j] === '\\') { slashes++; j--; }
    if (slashes % 2 === 0) return idx;
    idx = text.indexOf(needle, idx + needle.length);
  }
  return -1;
}

function findInlineDollarClose(text, start) {
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '`') {
      let len = 1;
      while (text[i + len] === '`') len++;
      const close = text.indexOf('`'.repeat(len), i + len);
      if (close !== -1) { i = close + len - 1; continue; }
    }
    if (ch === '\n') return -1;
    if (ch === '$') {
      if (/\s/.test(text[i - 1] || '')) return -1;
      if (/\d/.test(text[i + 1] || '')) return -1;
      return i;
    }
  }
  return -1;
}

function scanMath(text, chunks) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];

    if (c === '\\') {
      const next = text[i + 1];
      if (next === '[') {
        const close = findUnescaped(text, '\\]', i + 2);
        if (close !== -1) {
          out += placeholder(text.slice(i + 2, close), true, chunks);
          i = close + 2;
          continue;
        }
      } else if (next === '(') {
        const close = findUnescaped(text, '\\)', i + 2);
        if (close !== -1) {
          out += placeholder(text.slice(i + 2, close), false, chunks);
          i = close + 2;
          continue;
        }
      }
      out += c + (next === undefined ? '' : next);
      i += 2;
      continue;
    }

    if (c === '`') {
      let len = 1;
      while (text[i + len] === '`') len++;
      const close = text.indexOf('`'.repeat(len), i + len);
      if (close !== -1) {
        out += text.slice(i, close + len);
        i = close + len;
        continue;
      }
      out += '`'.repeat(len);
      i += len;
      continue;
    }

    if (c === '$') {
      if (text[i + 1] === '$') {
        const close = findUnescaped(text, '$$', i + 2);
        if (close !== -1) {
          out += placeholder(text.slice(i + 2, close), true, chunks);
          i = close + 2;
          continue;
        }
        out += '$$';
        i += 2;
        continue;
      }
      const next = text[i + 1];
      if (next && !/\s/.test(next) && next !== '$') {
        const close = findInlineDollarClose(text, i + 1);
        if (close !== -1) {
          const tex = text.slice(i + 1, close);
          if (tex.trim()) {
            out += placeholder(tex, false, chunks);
            i = close + 1;
            continue;
          }
        }
      }
      out += '$';
      i++;
      continue;
    }

    out += c;
    i++;
  }
  return out;
}

/* Replace math with placeholders, skipping fenced code blocks entirely. */
function extractMath(source) {
  const chunks = [];
  const lines = source.split('\n');
  let out = '';
  let normal = '';
  let fence = null;
  let fenceBuf = '';

  const flushNormal = () => {
    if (normal) { out += scanMath(normal, chunks); normal = ''; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const eol = i < lines.length - 1 ? '\n' : '';

    if (fence) {
      fenceBuf += line + eol;
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
        out += fenceBuf;
        fenceBuf = '';
        fence = null;
      }
      continue;
    }

    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      flushNormal();
      fence = { ch: open[1][0], len: open[1].length };
      fenceBuf = line + eol;
      continue;
    }

    normal += line + eol;
  }

  if (fenceBuf) out += fenceBuf;
  flushNormal();
  return { text: out, chunks };
}

function stripFrontmatter(source) {
  const m = source.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
  if (!m) return source;
  if (!/^\s*[\w-]+\s*:/m.test(m[1])) return source;
  return source.slice(m[0].length);
}

/* ------------------------------------------------------------------ *
 * CSV support
 * ------------------------------------------------------------------ */
function loadCsvSettings() {
  let saved = {};
  try {
    saved = JSON.parse(stored(STORE.csv, '{}')) || {};
  } catch (e) {
    saved = {};
  }
  const settings = Object.assign({}, CSV_DEFAULTS);
  if (
    typeof saved.delimiter === 'string' &&
    (saved.delimiter === 'auto' ||
      (saved.delimiter.length > 0 && saved.delimiter.length <= 3))
  ) {
    settings.delimiter = saved.delimiter;
  }
  if (saved.quote === '"' || saved.quote === "'" || saved.quote === '') {
    settings.quote = saved.quote;
  }
  for (const key of ['header', 'trim', 'skipEmpty', 'rowNumbers', 'wrap']) {
    if (typeof saved[key] === 'boolean') settings[key] = saved[key];
  }
  return settings;
}

function saveCsvSettings() {
  store(STORE.csv, JSON.stringify(state.csvSettings || CSV_DEFAULTS));
}

function preferredCsvDelimiter() {
  const path = (state.docPath || '').toLowerCase();
  return path.endsWith('.tsv') || path.endsWith('.tab') ? '\t' : ',';
}

function parseDelimited(text, options) {
  const delimiter = options.delimiter || ',';
  const quote = options.quote || '';
  const trim = !!options.trim;
  const skipEmpty = !!options.skipEmpty;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let fieldStarted = false;
  let inQuotes = false;
  let i = 0;

  const endField = () => {
    let value = field;
    if (trim) value = value.trim();
    row.push(value);
    field = '';
    fieldStarted = false;
  };

  const endRow = () => {
    if (!(skipEmpty && row.length === 1 && row[0].trim() === '')) rows.push(row);
    row = [];
  };

  while (i < source.length) {
    const ch = source[i];
    if (inQuotes) {
      if (quote && ch === quote) {
        if (source[i + 1] === quote) {
          field += quote;
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    const atFieldStart = trim ? field.trim() === '' : field === '';
    if (quote && ch === quote && atFieldStart) {
      if (trim) field = '';
      inQuotes = true;
      fieldStarted = true;
      i++;
      continue;
    }

    if (delimiter && source.startsWith(delimiter, i)) {
      endField();
      i += delimiter.length;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      endField();
      endRow();
      i++;
      continue;
    }

    field += ch;
    fieldStarted = true;
    i++;
  }

  if (field !== '' || fieldStarted || row.length > 0) {
    endField();
    endRow();
  }
  return rows;
}

function detectCsvDelimiter(text, quote, preferred) {
  const sampleLines = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(0, 40);
  if (!sampleLines.length) return preferred;
  const sample = sampleLines.join('\n');
  let best = preferred;
  let bestScore = -1;

  for (const delimiter of ['\t', ',', ';', '|']) {
    const rows = parseDelimited(sample, {
      delimiter,
      quote,
      trim: false,
      skipEmpty: true,
    });
    if (!rows.length) continue;
    const counts = rows.map((row) => row.length).filter((count) => count > 1);
    if (!counts.length) continue;
    const frequency = new Map();
    counts.forEach((count) => frequency.set(count, (frequency.get(count) || 0) + 1));
    let modal = 0;
    let modalCount = 0;
    frequency.forEach((count, columns) => {
      if (count > modalCount) {
        modal = columns;
        modalCount = count;
      }
    });
    if (modal < 2) continue;
    const consistency = modalCount / rows.length;
    const score =
      consistency * 100 + Math.min(modal, 25) + (delimiter === preferred ? 0.5 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = delimiter;
    }
  }
  return best;
}

function resolveCsvDelimiter(source) {
  const settings = state.csvSettings || CSV_DEFAULTS;
  if (settings.delimiter !== 'auto') return settings.delimiter || ',';
  return detectCsvDelimiter(source, settings.quote, preferredCsvDelimiter());
}

function delimiterName(delimiter) {
  if (!delimiter) return 'comma';
  if (delimiter === '\t') return 'tab';
  if (delimiter === ',') return 'comma';
  if (delimiter === ';') return 'semicolon';
  if (delimiter === '|') return 'pipe';
  return 'custom "' + delimiter + '"';
}

function columnName(index) {
  let value = index + 1;
  let name = '';
  while (value > 0) {
    value--;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function isTsvDocument() {
  const path = (state.docPath || '').toLowerCase();
  return path.endsWith('.tsv') || path.endsWith('.tab');
}

function computeCsvData(source) {
  const settings = state.csvSettings || CSV_DEFAULTS;
  const delimiter = resolveCsvDelimiter(source);
  const rows = parseDelimited(source, {
    delimiter,
    quote: settings.quote,
    trim: settings.trim,
    skipEmpty: settings.skipEmpty,
  });
  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const header = settings.header && rows.length ? rows[0] : null;
  const dataRows = header ? rows.slice(1) : rows;
  const ragged = rows.reduce(
    (count, row) => count + (row.length !== cols ? 1 : 0),
    0
  );
  return { settings, delimiter, rows, header, dataRows, cols, ragged };
}

function csvColumnValues(data, column) {
  const values = [];
  data.dataRows.forEach((row, sourceIndex) => {
    const raw =
      row[column] === undefined || row[column] === null ? '' : String(row[column]);
    const text = raw.trim();
    if (text !== '') values.push({ text, sourceIndex });
  });
  return values;
}

function csvColumnLabel(data, column) {
  const header = data.header ? data.header[column] : '';
  return header !== undefined && header !== null && String(header).trim() !== ''
    ? String(header)
    : columnName(column);
}

function csvColumnIsNumeric(data, column) {
  const values = csvColumnValues(data, column);
  return values.length > 0 && values.every((item) => CSV_NUMERIC_RE.test(item.text));
}

function analyzeCsvColumn(data, column) {
  const values = csvColumnValues(data, column);
  if (values.length < 2) return null;

  const numericValues = values.filter((item) => CSV_NUMERIC_RE.test(item.text));
  if (numericValues.length / values.length >= 0.8) {
    return {
      type: 'numeric',
      label: csvColumnLabel(data, column),
      values: numericValues.map((item) => ({
        value: Number(item.text),
        sourceIndex: item.sourceIndex,
      })),
      total: values.length,
      skipped: values.length - numericValues.length,
      blanks: data.dataRows.length - values.length,
    };
  }

  const counts = new Map();
  values.forEach((item) => counts.set(item.text, (counts.get(item.text) || 0) + 1));
  // A column of unique strings is not an interesting chart.
  if (counts.size < 2 || counts.size >= values.length) return null;

  let items = Array.from(counts, ([label, count]) => ({ label, count })).sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label)
  );
  let grouped = 0;
  if (items.length > 12) {
    const rest = items.slice(10);
    grouped = rest.length;
    items = items.slice(0, 10);
    items.push({
      label: 'Other',
      count: rest.reduce((sum, item) => sum + item.count, 0),
      other: true,
    });
  }
  return {
    type: 'categorical',
    label: csvColumnLabel(data, column),
    items,
    total: values.length,
    categories: counts.size,
    grouped,
    blanks: data.dataRows.length - values.length,
  };
}

function sortCsvRows(data, sort) {
  const rows = data.dataRows.map((cells, sourceIndex) => ({ cells, sourceIndex }));
  if (!sort) return rows;
  const numeric = csvColumnIsNumeric(data, sort.column);
  rows.sort((a, b) => {
    const av = a.cells[sort.column] == null ? '' : String(a.cells[sort.column]).trim();
    const bv = b.cells[sort.column] == null ? '' : String(b.cells[sort.column]).trim();
    const aEmpty = av === '';
    const bEmpty = bv === '';
    if (aEmpty || bEmpty) {
      if (aEmpty && bEmpty) return a.sourceIndex - b.sourceIndex;
      return aEmpty ? 1 : -1;
    }
    let comparison;
    if (numeric) {
      comparison = Number(av) - Number(bv);
    } else {
      comparison = av.localeCompare(bv, undefined, {
        numeric: true,
        sensitivity: 'base',
      });
    }
    if (comparison === 0) comparison = a.sourceIndex - b.sourceIndex;
    return comparison * sort.direction;
  });
  return rows;
}

function csvCellText(row, column) {
  const value = row[column];
  return value === undefined || value === null ? '' : String(value);
}

function parseCsvNumber(value) {
  const text = String(value == null ? '' : value).trim();
  if (!CSV_NUMERIC_RE.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

let csvDateMonthFirst = null;
function csvPrefersMonthFirst() {
  if (csvDateMonthFirst !== null) return csvDateMonthFirst;
  try {
    const parts = new Intl.DateTimeFormat(undefined, {
      month: 'numeric',
      day: 'numeric',
    }).formatToParts(new Date(Date.UTC(2000, 0, 2)));
    const order = parts
      .filter((part) => part.type === 'month' || part.type === 'day')
      .map((part) => part.type);
    csvDateMonthFirst = order[0] === 'month';
  } catch (e) {
    csvDateMonthFirst = false;
  }
  return csvDateMonthFirst;
}

function csvDaysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function csvDateTimestamp(year, month, day, hour, minute, second, millis, zone) {
  if (
    !Number.isInteger(year) ||
    year < 1000 ||
    year > 9999 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > csvDaysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    millis < 0 ||
    millis > 999
  ) {
    return null;
  }
  let timestamp = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  if (zone && zone !== 'Z') {
    const sign = zone.charAt(0) === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (
      !Number.isFinite(offsetHours) ||
      !Number.isFinite(offsetMinutes) ||
      offsetHours > 23 ||
      offsetMinutes > 59
    ) {
      return null;
    }
    timestamp -= sign * (offsetHours * 60 + offsetMinutes) * 60000;
  }
  return timestamp;
}

// Parses ISO dates and the common day/month/year and month/day/year forms.
// `order` is either "dmy" or "mdy" and only matters for ambiguous dates.
function parseCsvDate(value, order) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  let year;
  let month;
  let day;
  let match = CSV_ISO_DATE_RE.exec(text);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = CSV_NAMED_DATE_MDY_RE.exec(text);
    if (match) {
      month = CSV_MONTH_NAMES[match[1].toLowerCase()];
      day = Number(match[2]);
      year = Number(match[3]);
    } else {
      match = CSV_NAMED_DATE_DMY_RE.exec(text);
      if (match) {
        day = Number(match[1]);
        month = CSV_MONTH_NAMES[match[2].toLowerCase()];
        year = Number(match[3]);
      } else {
        match = CSV_ALT_DATE_RE.exec(text);
        if (!match) return null;
        const first = Number(match[1]);
        const second = Number(match[2]);
        year = Number(match[3]);
        if (first > 12) {
          day = first;
          month = second;
        } else if (second > 12) {
          month = first;
          day = second;
        } else if (order === 'dmy') {
          day = first;
          month = second;
        } else {
          month = first;
          day = second;
        }
      }
    }
  }
  if (!month || !day || !year) return null;
  const hour = match[4] == null ? 0 : Number(match[4]);
  const minute = match[5] == null ? 0 : Number(match[5]);
  const second = match[6] == null ? 0 : Number(match[6]);
  const millis = match[7] == null ? 0 : Number(String(match[7]).padEnd(3, '0'));
  const zone = match[8] || null;
  return csvDateTimestamp(year, month, day, hour, minute, second, millis, zone);
}

function detectCsvDateOrder(values) {
  let dayFirst = 0;
  let monthFirst = 0;
  values.forEach((item) => {
    const match = CSV_ALT_DATE_RE.exec(item.text);
    if (!match) return;
    const first = Number(match[1]);
    const second = Number(match[2]);
    if (first > 12 && second <= 12) dayFirst++;
    else if (second > 12 && first <= 12) monthFirst++;
  });
  if (dayFirst !== monthFirst) return dayFirst > monthFirst ? 'dmy' : 'mdy';
  return csvPrefersMonthFirst() ? 'mdy' : 'dmy';
}

function csvColumnFilterInfo(data, column) {
  const values = csvColumnValues(data, column);
  if (!values.length) {
    return { kind: 'string', dateOrder: csvPrefersMonthFirst() ? 'mdy' : 'dmy' };
  }
  let numeric = 0;
  values.forEach((item) => {
    if (CSV_NUMERIC_RE.test(item.text)) numeric++;
  });
  if (numeric / values.length >= 0.8) {
    return { kind: 'numeric', dateOrder: csvPrefersMonthFirst() ? 'mdy' : 'dmy' };
  }
  const dateOrder = detectCsvDateOrder(values);
  let date = 0;
  values.forEach((item) => {
    if (!CSV_NUMERIC_RE.test(item.text) && parseCsvDate(item.text, dateOrder) !== null) {
      date++;
    }
  });
  if (date / values.length >= 0.8) return { kind: 'date', dateOrder };
  return { kind: 'string', dateOrder };
}

function looksLikeCsvRegex(text) {
  if (!text || text.length < 2) return false;
  return (
    text.charAt(0) === '^' ||
    text.charAt(text.length - 1) === '$' ||
    /\\[dDwWsSbB]/.test(text) ||
    /\.\*|\.\+/.test(text) ||
    /\(\?:|\(\?=|\(\?!|\(\?<[=!]/.test(text)
  );
}

function compileCsvRegex(body, flags) {
  let pattern = String(body == null ? '' : body);
  let normalized = String(flags || '').toLowerCase().replace(/[^imsu]/g, '');
  // Regex filters are case-insensitive by default, like plain text filters.
  if (normalized.indexOf('i') === -1) normalized += 'i';
  // Be forgiving with PCRE-style inline case-insensitivity.
  if (pattern.indexOf('(?i)') === 0) {
    pattern = pattern.slice(4);
  }
  try {
    return new RegExp(pattern, normalized);
  } catch (e) {
    return null;
  }
}

function parseCsvFilterQuery(raw) {
  const text = String(raw == null ? '' : raw).trim();
  const match = /^(>=|<=|!=|==|=|>|<)\s*([\s\S]*)$/.exec(text);
  const operator = match ? (match[1] === '==' ? '=' : match[1]) : '';
  const operand = match ? match[2].trim() : text;
  let regex = null;
  let regexLike = false;

  if (operand.length >= 1 && operand.charAt(0) === '/') {
    regexLike = true;
    const end = operand.lastIndexOf('/');
    if (end > 0) {
      regex = compileCsvRegex(operand.slice(1, end), operand.slice(end + 1));
    } else {
      // An unfinished leading slash still filters as a regex while typing.
      regex = compileCsvRegex(operand.slice(1), '');
    }
  } else {
    const prefix = /^(?:re|regex):/i.exec(operand);
    if (prefix) {
      regexLike = true;
      let body = operand.slice(prefix[0].length);
      let flags = '';
      if (body.length >= 2 && body.charAt(0) === '/') {
        const end = body.lastIndexOf('/');
        if (end > 0) {
          flags = body.slice(end + 1);
          body = body.slice(1, end);
        }
      }
      regex = compileCsvRegex(body, flags);
    } else if (looksLikeCsvRegex(operand)) {
      const auto = compileCsvRegex(operand, '');
      if (auto) {
        regex = auto;
        regexLike = true;
      }
    }
  }

  return { operator, operand, regex, regexLike, hasOperator: !!match };
}

function isCsvSubsequence(value, query) {
  let index = 0;
  for (let i = 0; i < value.length && index < query.length; i++) {
    if (value.charAt(i) === query.charAt(index)) index++;
  }
  return index === query.length;
}

// Plain text filters use a case-insensitive substring match, then fall back to
// an ordered fuzzy subsequence so "grc hop" also finds "Grace Hopper".
function fuzzyCsvText(value, query) {
  const haystack = String(value == null ? '' : value).toLowerCase();
  const needle = String(query == null ? '' : query).toLowerCase().trim();
  if (!needle) return true;
  if (haystack.includes(needle)) return true;
  const tokens = needle.split(/\s+/).filter(Boolean);
  return tokens.every(
    (token) =>
      haystack.includes(token) ||
      (token.length >= 3 && isCsvSubsequence(haystack, token))
  );
}

function compareCsvOrder(left, right, operator) {
  if (operator === '>') return left > right;
  if (operator === '>=') return left >= right;
  if (operator === '<') return left < right;
  if (operator === '<=') return left <= right;
  if (operator === '=') return left === right;
  if (operator === '!=') return left !== right;
  return false;
}

function csvTextCondition(column, operator, operand, typedColumn) {
  const relational =
    operator === '>' || operator === '>=' || operator === '<' || operator === '<=';
  if (relational && typedColumn) return () => false;
  const target = operand.trim();
  const targetLower = target.toLowerCase();
  return (row) => {
    const text = csvCellText(row, column).trim();
    if (operator === '=') return text.toLowerCase() === targetLower;
    if (operator === '!=') return text.toLowerCase() !== targetLower;
    const comparison = text.localeCompare(target, undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    return compareCsvOrder(comparison, 0, operator);
  };
}

function buildCsvFilterCondition(data, entry) {
  const column = entry.column;
  const query = parseCsvFilterQuery(entry.query);
  const operator = query.operator;
  const operand = query.operand;

  if (query.regexLike) {
    if (!query.regex) return () => false;
    if (operator && operator !== '=' && operator !== '!=') return () => false;
    const test = (text) => query.regex.test(text);
    if (operator === '!=') return (row) => !test(csvCellText(row, column));
    return (row) => test(csvCellText(row, column));
  }

  if (!query.hasOperator) {
    return (row) => fuzzyCsvText(csvCellText(row, column), operand);
  }

  if (operand === '') {
    if (operator === '=') return (row) => csvCellText(row, column).trim() === '';
    if (operator === '!=') return (row) => csvCellText(row, column).trim() !== '';
    return () => false;
  }

  const info = csvColumnFilterInfo(data, column);
  if (info.kind === 'numeric') {
    const target = parseCsvNumber(operand);
    if (target === null) return csvTextCondition(column, operator, operand, true);
    return (row) => {
      const value = parseCsvNumber(csvCellText(row, column));
      return value !== null && compareCsvOrder(value, target, operator);
    };
  }
  if (info.kind === 'date') {
    const target = parseCsvDate(operand, info.dateOrder);
    if (target === null) return csvTextCondition(column, operator, operand, true);
    return (row) => {
      const value = parseCsvDate(csvCellText(row, column), info.dateOrder);
      return value !== null && compareCsvOrder(value, target, operator);
    };
  }
  return csvTextCondition(column, operator, operand, false);
}

function activeCsvFilters() {
  const filters = state.csvFilters || {};
  return Object.keys(filters)
    .map((key) => ({
      column: Number(key),
      query: String(filters[key] == null ? '' : filters[key]).trim(),
    }))
    .filter((entry) => Number.isInteger(entry.column) && entry.query !== '');
}

function hasActiveCsvFilters() {
  return activeCsvFilters().length > 0;
}

function clearCsvFilters() {
  state.csvFilters = {};
}

function pruneCsvFilters(cols) {
  if (!state.csvFilters) {
    state.csvFilters = {};
    return;
  }
  Object.keys(state.csvFilters).forEach((key) => {
    const column = Number(key);
    if (!Number.isInteger(column) || column < 0 || column >= cols) {
      delete state.csvFilters[key];
    }
  });
}

// Returns a shallow copy of the parsed data with only the rows that match the
// active column filters. The header, column count and delimiter are kept.
function filteredCsvData(data) {
  const filters = activeCsvFilters();
  if (!filters.length) return data;
  const conditions = filters.map((entry) => buildCsvFilterCondition(data, entry));
  const dataRows = data.dataRows.filter((row) =>
    conditions.every((condition) => condition(row))
  );
  return Object.assign({}, data, { dataRows });
}

function csvColumnIsValid(column) {
  if (!Number.isInteger(column)) return false;
  if (!state.csvStats) return column >= 0;
  return column >= 0 && column < state.csvStats.cols;
}

function preferredCsvFilterColumn() {
  if (csvColumnIsValid(state.csvActiveColumn)) return state.csvActiveColumn;
  for (let i = state.csvColumns.length - 1; i >= 0; i--) {
    if (csvColumnIsValid(state.csvColumns[i])) return state.csvColumns[i];
  }
  if (state.csvStats && state.csvStats.cols > 0) return 0;
  return null;
}

function syncCsvFilterButton() {
  if (!dom.csvFilterBtn) return;
  const isCsv = state.kind === 'csv';
  const visible = !!state.csvFiltersVisible;
  const count = isCsv ? activeCsvFilters().length : 0;
  dom.csvFilterBtn.hidden = !isCsv || state.mode === 'edit';
  dom.csvFilterBtn.setAttribute('aria-expanded', String(visible));
  dom.csvFilterBtn.classList.toggle('has-filters', count > 0);
  dom.csvFilterBtn.title = (visible ? 'Hide' : 'Show') + ' column filters';
  if (dom.csvFilterLabel) {
    dom.csvFilterLabel.textContent = count ? 'Filters · ' + count : 'Filters';
  }
}

function setCsvFiltersVisible(show, focusColumn) {
  const next = !!show;
  const changed = state.csvFiltersVisible !== next;
  state.csvFiltersVisible = next;
  if (!next) {
    state.pendingCsvFilterFocus = null;
  } else if (changed || focusColumn != null) {
    const column = focusColumn != null ? focusColumn : preferredCsvFilterColumn();
    state.pendingCsvFilterFocus = Number.isInteger(column)
      ? { column, caret: null }
      : null;
  }
  syncCsvFilterButton();
  if (changed && state.kind === 'csv' && state.hasDoc && state.mode !== 'edit') {
    scheduleRender(true);
  }
}

function markCsvActiveColumn(column) {
  if (!dom.preview) return;
  dom.preview
    .querySelectorAll('.csv-table th.active, .csv-table td.col-active')
    .forEach((element) => element.classList.remove('active', 'col-active'));
  if (state.csvColumns.includes(column)) return;
  dom.preview
    .querySelectorAll('.csv-table tbody td[data-column="' + column + '"]')
    .forEach((cell) => cell.classList.add('col-active'));
  const sortButton = dom.preview.querySelector(
    '.csv-table .csv-sort[data-column="' + column + '"]'
  );
  const header = sortButton && sortButton.closest('th');
  if (header) header.classList.add('active');
}

function handleCsvCellMouseDown(event) {
  if (state.kind !== 'csv' || event.button !== 0) return;
  const cell = event.target.closest('#preview .csv-table tbody td[data-column]');
  if (!cell) return;
  const column = Number(cell.getAttribute('data-column'));
  if (!Number.isInteger(column)) return;
  state.csvActiveColumn = column;
  markCsvActiveColumn(column);
  const focused = document.activeElement;
  if (focused && focused !== document.body && isTypingTarget(focused)) {
    try {
      focused.blur();
    } catch (e) {}
  }
}

function handleCsvFilterStartTyping(event) {
  if (event.defaultPrevented || event.isComposing) return;
  if (state.kind !== 'csv' || !state.hasDoc || state.mode === 'edit') return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (typeof event.key !== 'string' || event.key.length !== 1 || event.key === ' ') return;
  if (isTypingTarget(event.target)) return;
  if (
    !dom.lightbox.hidden ||
    !dom.chartOverlay.hidden ||
    !dom.shortcuts.hidden ||
    !dom.csvPanel.hidden
  ) {
    return;
  }

  let column = state.csvActiveColumn;
  if (!csvColumnIsValid(column)) {
    column = state.csvColumns.length ? state.csvColumns[state.csvColumns.length - 1] : null;
  }
  if (!csvColumnIsValid(column)) return;

  event.preventDefault();
  if (!state.csvFilters) state.csvFilters = {};
  state.csvFiltersVisible = true;
  state.csvFilters[column] = event.key;
  state.pendingCsvFilterFocus = { column, caret: event.key.length };
  syncCsvFilterButton();
  scheduleRender(true);
}

function setupCsvFilters() {
  if (dom.csvFilterBtn) {
    dom.csvFilterBtn.addEventListener('click', () => {
      setCsvFiltersVisible(!state.csvFiltersVisible);
    });
  }
  document.addEventListener('keydown', handleCsvFilterStartTyping);
}

function focusCsvFilterInput(input, start, end, selectAll) {
  if (!input) return;
  try {
    input.focus({ preventScroll: true });
  } catch (e) {
    try {
      input.focus();
    } catch (e2) {}
  }
  try {
    if (selectAll) input.select();
    else if (start != null && typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(start, end == null ? start : end);
    }
  } catch (e) {}
}

function updateCsvPanelNote() {
  if (!dom.csvDetected) return;
  const stats = state.csvStats;
  const settings = state.csvSettings || CSV_DEFAULTS;
  if (!stats) {
    dom.csvDetected.textContent = '';
    return;
  }
  const prefix =
    settings.delimiter === 'auto' ? 'Auto-detected separator: ' : 'Separator: ';
  let text =
    prefix +
    delimiterName(stats.delimiter) +
    ' · ' +
    formatCount(stats.rows) +
    (stats.rows === 1 ? ' row' : ' rows') +
    ' · ' +
    formatCount(stats.cols) +
    (stats.cols === 1 ? ' column' : ' columns');
  if (stats.ragged) {
    text += ' · ' + formatCount(stats.ragged) + ' ragged';
  }
  dom.csvDetected.textContent = text;
}

function clearCsvSelection() {
  state.csvColumns = [];
  if (dom.csvChartBtn) dom.csvChartBtn.hidden = true;
}

function updateCsvChartButton(data, available) {
  if (!dom.csvChartBtn) return;
  dom.csvChartBtn.hidden = !available;
  if (!available) {
    dom.csvChartLabel.textContent = 'Chart';
    dom.csvChartBtn.title = 'Chart selected columns';
    return;
  }
  const labels = state.csvColumns.map((column) => csvColumnLabel(data, column));
  dom.csvChartLabel.textContent =
    state.csvColumns.length === 1 ? 'Chart' : 'Chart · ' + state.csvColumns.length;
  const text =
    'Chart selected columns: ' +
    labels.join(', ') +
    ' · ' + modLabel() + '-click headers to compare';
  dom.csvChartBtn.title = text;
  dom.csvChartBtn.setAttribute('aria-label', text);
}

function renderCsvPreview(source) {
  state.taskMap = [];
  const activeElement = document.activeElement;
  const filterFocus =
    activeElement &&
    activeElement.classList &&
    activeElement.classList.contains('csv-filter') &&
    dom.preview.contains(activeElement)
      ? {
          column: activeElement.getAttribute('data-column'),
          start: activeElement.selectionStart,
          end: activeElement.selectionEnd,
        }
      : null;
  const data = computeCsvData(source);

  const seenColumns = new Set();
  state.csvColumns = state.csvColumns.filter((column) => {
    if (
      !Number.isInteger(column) ||
      column < 0 ||
      column >= data.cols ||
      seenColumns.has(column)
    ) {
      return false;
    }
    seenColumns.add(column);
    return true;
  });
  if (state.csvSort && (state.csvSort.column < 0 || state.csvSort.column >= data.cols)) {
    state.csvSort = null;
  }
  if (
    state.csvActiveColumn != null &&
    (state.csvActiveColumn < 0 || state.csvActiveColumn >= data.cols)
  ) {
    state.csvActiveColumn = null;
  }
  pruneCsvFilters(data.cols);
  const filtered = filteredCsvData(data);

  const numericSelected = state.csvColumns.filter((column) => {
    const info = analyzeCsvColumn(filtered, column);
    return info && info.type === 'numeric';
  });
  const chartAvailable =
    state.csvColumns.length === 1
      ? !!analyzeCsvColumn(filtered, state.csvColumns[0])
      : state.csvColumns.length > 1 && numericSelected.length > 0;
  updateCsvChartButton(data, chartAvailable);

  const allRows = sortCsvRows(filtered, state.csvSort);
  const shownRows = allRows.slice(0, CSV_MAX_ROWS);
  const shownCols = Math.min(data.cols, CSV_MAX_COLS);
  state.csvStats = {
    rows: data.dataRows.length,
    filteredRows: filtered.dataRows.length,
    cols: data.cols,
    ragged: data.ragged,
    delimiter: data.delimiter,
    header: !!data.header,
    truncatedRows: filtered.dataRows.length - shownRows.length,
    truncatedCols: data.cols - shownCols,
  };

  const previousTop = dom.previewPane.scrollTop;
  const previousLeft = dom.previewPane.scrollLeft;
  const view = document.createElement('div');
  view.className = 'csv-view';

  const messages = [];
  if (state.csvStats.truncatedRows > 0) {
    messages.push(
      'Showing the first ' +
        formatCount(CSV_MAX_ROWS) +
        ' of ' +
        formatCount(filtered.dataRows.length) +
        (hasActiveCsvFilters() ? ' matching data rows.' : ' data rows.')
    );
  }
  if (state.csvStats.truncatedCols > 0) {
    messages.push(
      'Showing the first ' +
        formatCount(CSV_MAX_COLS) +
        ' of ' +
        formatCount(data.cols) +
        ' columns.'
    );
  }
  if (data.ragged > 0) {
    messages.push(
      formatCount(data.ragged) +
        (data.ragged === 1 ? ' row has' : ' rows have') +
        ' a different number of columns.'
    );
  }
  if (messages.length) {
    const notice = document.createElement('div');
    notice.className = 'csv-notice i18n-ui';
    messages.forEach((message) => {
      const line = document.createElement('div');
      line.textContent = message;
      notice.appendChild(line);
    });
    view.appendChild(notice);
  }

  const filtering = hasActiveCsvFilters();
  if (filtering) {
    const bar = document.createElement('div');
    bar.className = 'csv-filter-bar i18n-ui';
    const summary = document.createElement('span');
    summary.className = 'csv-filter-summary';
    summary.textContent =
      'Showing ' +
      formatCount(filtered.dataRows.length) +
      ' of ' +
      formatCount(data.dataRows.length) +
      (data.dataRows.length === 1 ? ' row' : ' rows');
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'csv-filter-clear';
    clear.textContent = 'Clear filters';
    clear.title = 'Clear all column filters';
    bar.append(summary, clear);
    view.appendChild(bar);
  }

  if (!data.rows.length || data.cols === 0) {
    const empty = document.createElement('div');
    empty.className = 'csv-empty i18n-ui';
    empty.textContent = 'No rows to preview. Start typing CSV above.';
    view.appendChild(empty);
  } else {
    const table = document.createElement('table');
    table.className = 'csv-table' + (data.settings.wrap ? '' : ' no-wrap');

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    if (data.settings.rowNumbers) {
      const corner = document.createElement('th');
      corner.className = 'rownum';
      corner.textContent = '#';
      headRow.appendChild(corner);
    }
    for (let column = 0; column < shownCols; column++) {
      const th = document.createElement('th');
      const label = csvColumnLabel(data, column);
      const selected = state.csvColumns.includes(column);
      const sortState =
        state.csvSort && state.csvSort.column === column ? state.csvSort : null;
      if (selected) th.classList.add('selected');
      if (state.csvActiveColumn === column && !selected) th.classList.add('active');
      if (!data.header || String(data.header[column] || '').trim() === '') {
        th.classList.add('synthetic');
      }
      th.setAttribute(
        'aria-sort',
        sortState ? (sortState.direction === 1 ? 'ascending' : 'descending') : 'none'
      );

      const inner = document.createElement('div');
      inner.className = 'csv-th-inner';

      const sortButton = document.createElement('button');
      sortButton.type = 'button';
      sortButton.className = 'csv-sort i18n-ui';
      sortButton.setAttribute('data-column', String(column));
      sortButton.title =
        'Sort by ' + label + ' · ' + modLabel() + '-click to compare columns';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'csv-sort-label';
      labelSpan.textContent = label;
      const indicator = document.createElement('span');
      indicator.className = 'csv-sort-indicator' + (sortState ? ' active' : '');
      indicator.textContent = sortState ? (sortState.direction === 1 ? '↑' : '↓') : '↕';
      indicator.setAttribute('aria-hidden', 'true');
      sortButton.append(labelSpan, indicator);
      inner.appendChild(sortButton);
      th.appendChild(inner);

      if (state.csvFiltersVisible) {
        const filterWrap = document.createElement('div');
        filterWrap.className = 'csv-filter-wrap';
        const filterInput = document.createElement('input');
        filterInput.type = 'search';
        filterInput.className = 'csv-filter i18n-ui';
        filterInput.placeholder = 'Filter';
        const filterValue =
          state.csvFilters && state.csvFilters[column] != null
            ? String(state.csvFilters[column])
            : '';
        filterInput.value = filterValue;
        const filterQuery = filterValue.trim() ? parseCsvFilterQuery(filterValue) : null;
        const invalidRegex = !!(filterQuery && filterQuery.regexLike && !filterQuery.regex);
        if (invalidRegex) {
          filterInput.classList.add('invalid');
          filterInput.setAttribute('aria-invalid', 'true');
        }
        const filterHelp =
          'Filter by ' +
          label +
          ' — numbers/dates: >, >=, <, <=, !=, = · text: fuzzy, /regex/ or re:pattern';
        filterInput.title = invalidRegex
          ? 'Invalid regular expression · ' + filterHelp
          : filterHelp;
        filterInput.setAttribute('data-column', String(column));
        filterInput.setAttribute('aria-label', 'Filter by ' + label);
        filterInput.spellcheck = false;
        filterInput.autocomplete = 'off';
        filterWrap.appendChild(filterInput);
        th.appendChild(filterWrap);
      }
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    shownRows.forEach((entry) => {
      const row = entry.cells;
      const tr = document.createElement('tr');
      if (data.settings.rowNumbers) {
        const rownum = document.createElement('td');
        rownum.className = 'rownum';
        rownum.textContent = String(entry.sourceIndex + 1);
        tr.appendChild(rownum);
      }
      for (let column = 0; column < shownCols; column++) {
        const td = document.createElement('td');
        const value =
          row[column] === undefined || row[column] === null
            ? ''
            : String(row[column]);
        td.textContent = value;
        td.setAttribute('data-column', String(column));
        if (state.csvColumns.includes(column)) td.classList.add('col-selected');
        else if (state.csvActiveColumn === column) td.classList.add('col-active');
        if (CSV_NUMERIC_RE.test(value.trim())) td.classList.add('numeric');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    view.appendChild(table);
    if (filtering && !shownRows.length) {
      const empty = document.createElement('div');
      empty.className = 'csv-empty i18n-ui';
      empty.textContent = 'No rows match the current filters.';
      view.appendChild(empty);
    }
  }

  dom.preview.replaceChildren(view);

  if (state.resetScroll) {
    dom.previewPane.scrollTop = 0;
    dom.previewPane.scrollLeft = 0;
    state.resetScroll = false;
    state.pendingPreviewScroll = null;
  } else if (state.pendingPreviewScroll != null) {
    dom.previewPane.scrollTop = state.pendingPreviewScroll;
    dom.previewPane.scrollLeft = 0;
    state.pendingPreviewScroll = null;
  } else {
    dom.previewPane.scrollTop = previousTop;
    dom.previewPane.scrollLeft = previousLeft;
  }

  if (filterFocus) {
    const next = view.querySelector(
      '.csv-filter[data-column="' + filterFocus.column + '"]'
    );
    focusCsvFilterInput(next, filterFocus.start, filterFocus.end, false);
  }

  if (state.pendingCsvFilterFocus) {
    const pendingFocus = state.pendingCsvFilterFocus;
    state.pendingCsvFilterFocus = null;
    const next = view.querySelector(
      '.csv-filter[data-column="' + pendingFocus.column + '"]'
    );
    focusCsvFilterInput(
      next,
      pendingFocus.caret,
      pendingFocus.caret,
      pendingFocus.caret == null
    );
  }

  syncCsvFilterButton();
  updateCsvPanelNote();
  updateStats();
}

/* ------------------------------------------------------------------ *
 * Todo.txt preview
 * ------------------------------------------------------------------ */
// One non-empty line is one task. Field edits are written back through a
// canonical todo.txt serializer; free-form words keep their order.
function loadTodoSettings() {
  const fallback = Object.assign({}, TODO_DEFAULTS);
  try {
    const saved = JSON.parse(stored(STORE.todo, '{}')) || {};
    return {
      filter: ['open', 'today', 'done', 'all'].includes(saved.filter)
        ? saved.filter
        : fallback.filter,
      sort: ['file', 'priority', 'due', 'newest', 'oldest', 'alpha'].includes(saved.sort)
        ? saved.sort
        : fallback.sort,
    };
  } catch (e) {
    return fallback;
  }
}

function todoSettings() {
  if (!state.todoSettings) state.todoSettings = loadTodoSettings();
  return state.todoSettings;
}

function saveTodoSettings() {
  if (state.todoSettings) store(STORE.todo, JSON.stringify(state.todoSettings));
}

function todoToday() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
}

function isTodoMetaToken(token) {
  if (token.length > 1 && (token[0] === '+' || token[0] === '@')) return true;
  const colon = token.indexOf(':');
  if (colon <= 0 || colon === token.length - 1) return false;
  const key = token.slice(0, colon);
  const value = token.slice(colon + 1);
  // A URL is technically key:value, but it is text, not task metadata.
  if (/^(?:https?|ftp|file|mailto|ssh|tel)$/i.test(key) && value.startsWith('//')) {
    return false;
  }
  return true;
}

function todoTokenKind(token) {
  if (token[0] === '+') return 'project';
  if (token[0] === '@') return 'context';
  return 'key';
}

function parseTodoTask(raw) {
  if (raw == null) return null;
  const line = String(raw).replace(/\r$/, '');
  let rest = line.trim();
  if (!rest) return null;

  let completed = false;
  let completionDate = null;
  let priority = null;
  let creationDate = null;

  if (/^x(?:\s|$)/.test(rest)) {
    completed = true;
    rest = rest.slice(1).trimStart();
    const match = rest.match(/^(\d{4}-\d{2}-\d{2})(?=\s|$)/);
    if (match) {
      completionDate = match[1];
      rest = rest.slice(match[0].length).trimStart();
    }
  }

  let match = rest.match(/^\(([A-Z])\)(?=\s|$)/);
  if (match) {
    priority = match[1];
    rest = rest.slice(match[0].length).trimStart();
  }

  if (completed && !priority) {
    // todo.txt recommends preserving priority on completion as `pri:A`.
    // Accept it anywhere in the line, including before the creation date.
    const pri = rest.match(/(?:^|\s)pri:([A-Z])(?=\s|$)/);
    if (pri) {
      priority = pri[1];
      rest = (rest.slice(0, pri.index) + rest.slice(pri.index + pri[0].length)).trim();
    }
  }

  match = rest.match(/^(\d{4}-\d{2}-\d{2})(?=\s|$)/);
  if (match) {
    creationDate = match[1];
    rest = rest.slice(match[0].length).trimStart();
  }

  const tokens = rest.split(/\s+/).filter(Boolean);

  const meta = [];
  const text = [];
  tokens.forEach((token) => {
    if (isTodoMetaToken(token)) {
      if (!meta.includes(token)) meta.push(token);
    } else {
      text.push(token);
    }
  });

  return {
    completed,
    completionDate,
    priority,
    creationDate,
    text: text.join(' '),
    meta,
    raw: line,
  };
}

function todoBuildDescription(task) {
  return [task.text, ...task.meta].filter(Boolean).join(' ').trim();
}

function serializeTodoTask(task) {
  const parts = [];
  if (task.completed) {
    parts.push('x');
    if (task.completionDate) parts.push(task.completionDate);
    if (task.creationDate) parts.push(task.creationDate);
    const description = todoBuildDescription(task);
    if (description) parts.push(description);
    // Keep priorities in the recommended key:value form, after the dates.
    if (task.priority) parts.push('pri:' + task.priority);
  } else {
    if (task.priority) parts.push('(' + task.priority + ')');
    if (task.creationDate) parts.push(task.creationDate);
    const description = todoBuildDescription(task);
    if (description) parts.push(description);
  }
  return parts.join(' ');
}

function parseTodoSource(source) {
  const lines = String(source == null ? '' : source).split('\n');
  const entries = [];
  lines.forEach((line, index) => {
    const task = parseTodoTask(line);
    if (task) entries.push({ line: index, raw: line, task });
  });
  return entries;
}

function todoDueDate(task) {
  for (const token of task.meta) {
    const match = token.match(/^due:(\d{4}-\d{2}-\d{2})$/i);
    if (match) return match[1];
  }
  return null;
}

// Subtasks are stored as ordinary todo.txt metadata: a parent gets `id:N`
// only while it has children, and every child points back with `p:N`.
function todoMetaNumber(task, key) {
  if (!task || !Array.isArray(task.meta)) return null;
  for (const token of task.meta) {
    const colon = token.indexOf(':');
    if (colon <= 0) continue;
    if (token.slice(0, colon).toLowerCase() !== key) continue;
    const value = token.slice(colon + 1);
    if (/^\d+$/.test(value) && Number(value) > 0) return String(Number(value));
  }
  return null;
}

function todoTaskId(task) {
  return todoMetaNumber(task, 'id');
}

function todoTaskParentId(task) {
  return todoMetaNumber(task, 'p');
}

function setTodoMetaKey(task, key, value) {
  if (!task || !Array.isArray(task.meta)) return false;
  const before = task.meta.join('\u0000');
  const pattern = new RegExp('^' + key + ':', 'i');
  const token = value == null || value === '' ? null : key + ':' + String(value);
  const next = [];
  let placed = false;
  task.meta.forEach((item) => {
    if (!pattern.test(item)) {
      next.push(item);
      return;
    }
    if (token && !placed) {
      next.push(token);
      placed = true;
    }
  });
  if (token && !placed) next.push(token);
  task.meta = next;
  return task.meta.join('\u0000') !== before;
}

function removeTodoMetaKey(task, key) {
  return setTodoMetaKey(task, key, null);
}

function todoUsedIds(entries) {
  const used = new Set();
  entries.forEach(({ task }) => {
    task.meta.forEach((token) => {
      const colon = token.indexOf(':');
      if (colon <= 0) return;
      const key = token.slice(0, colon).toLowerCase();
      if (key !== 'id' && key !== 'p') return;
      const value = token.slice(colon + 1);
      if (/^\d+$/.test(value)) used.add(String(Number(value)));
    });
  });
  return used;
}

function takeNextTodoId(used) {
  let value = 1;
  while (used.has(String(value))) value++;
  used.add(String(value));
  return String(value);
}

function buildTodoTree(entries) {
  const byLine = new Map();
  const idMap = new Map();
  entries.forEach((entry) => {
    byLine.set(entry.line, entry);
    const id = todoTaskId(entry.task);
    if (id && !idMap.has(id)) idMap.set(id, entry);
  });

  const parentOf = new Map();
  entries.forEach((entry) => {
    const parentId = todoTaskParentId(entry.task);
    if (!parentId) return;
    const parent = idMap.get(parentId);
    if (!parent || parent.line === entry.line) return;
    parentOf.set(entry.line, parent.line);
  });

  // Drop the edge that closes a parent cycle so malformed files still render.
  entries.forEach((entry) => {
    let current = parentOf.get(entry.line);
    const seen = new Set([entry.line]);
    while (current != null) {
      if (seen.has(current)) {
        parentOf.delete(entry.line);
        break;
      }
      seen.add(current);
      current = parentOf.get(current);
    }
  });

  const childrenOf = new Map();
  entries.forEach((entry) => childrenOf.set(entry.line, []));
  const roots = [];
  entries.forEach((entry) => {
    const parentLine = parentOf.get(entry.line);
    if (parentLine != null && childrenOf.has(parentLine)) {
      childrenOf.get(parentLine).push(entry);
    } else {
      parentOf.delete(entry.line);
      roots.push(entry);
    }
  });
  return { entries, byLine, idMap, parentOf, childrenOf, roots };
}

function todoSubtreeLines(tree, line) {
  const result = [];
  const stack = [line];
  while (stack.length) {
    const current = stack.pop();
    result.push(current);
    const children = tree.childrenOf.get(current) || [];
    children.forEach((child) => stack.push(child.line));
  }
  return result;
}

function reconcileTodoLines(lines) {
  const entries = parseTodoSource(lines.join('\n'));
  if (!entries.length) return lines;
  const tree = buildTodoTree(entries);
  const used = todoUsedIds(entries);
  const touched = new Set();

  // A task keeps exactly one id while it is referenced by subtasks, and no
  // id at all as soon as its last subtask goes away.
  entries.forEach((entry) => {
    const children = tree.childrenOf.get(entry.line) || [];
    if (children.length) {
      const id = todoTaskId(entry.task);
      const nextId = id || takeNextTodoId(used);
      if (setTodoMetaKey(entry.task, 'id', nextId)) touched.add(entry.line);
    } else if (removeTodoMetaKey(entry.task, 'id')) {
      touched.add(entry.line);
    }
  });

  // Every p tag must point at an existing parent; dangling links become
  // ordinary top-level tasks.
  entries.forEach((entry) => {
    const parentLine = tree.parentOf.get(entry.line);
    if (parentLine == null) {
      if (removeTodoMetaKey(entry.task, 'p')) touched.add(entry.line);
      return;
    }
    const parent = tree.byLine.get(parentLine);
    const parentId = parent ? todoTaskId(parent.task) : null;
    if (!parentId) {
      if (removeTodoMetaKey(entry.task, 'p')) touched.add(entry.line);
      return;
    }
    if (setTodoMetaKey(entry.task, 'p', parentId)) touched.add(entry.line);
  });

  if (!touched.size) return lines;
  const nextLines = lines.slice();
  touched.forEach((line) => {
    const entry = tree.byLine.get(line);
    if (entry) nextLines[line] = serializeTodoTask(entry.task);
  });
  return nextLines;
}

function todoSummary(entries) {
  const today = todoToday();
  let open = 0;
  let done = 0;
  let dueToday = 0;
  let overdue = 0;
  entries.forEach(({ task }) => {
    if (task.completed) {
      done++;
      return;
    }
    open++;
    const due = todoDueDate(task);
    if (due === today) dueToday++;
    else if (due && due < today) overdue++;
  });
  return { total: entries.length, open, done, dueToday, overdue };
}

function todoPriorityRank(task) {
  return task.priority ? task.priority.charCodeAt(0) - 65 : 99;
}

function sortTodoEntries(entries, sort) {
  const decorated = entries.map((entry, index) => ({ entry, index }));
  decorated.sort((left, right) => {
    const a = left.entry.task;
    const b = right.entry.task;
    if (sort === 'priority') {
      const diff = todoPriorityRank(a) - todoPriorityRank(b);
      if (diff) return diff;
    } else if (sort === 'due') {
      const da = todoDueDate(a) || '9999-99-99';
      const db = todoDueDate(b) || '9999-99-99';
      if (da !== db) return da < db ? -1 : 1;
      const diff = todoPriorityRank(a) - todoPriorityRank(b);
      if (diff) return diff;
    } else if (sort === 'newest' || sort === 'oldest') {
      const da = a.creationDate || '';
      const db = b.creationDate || '';
      if (!da && db) return 1;
      if (da && !db) return -1;
      if (da !== db) {
        const order = da < db ? -1 : 1;
        return sort === 'newest' ? -order : order;
      }
    } else if (sort === 'alpha') {
      const diff = a.text.localeCompare(b.text, undefined, { sensitivity: 'base' });
      if (diff) return diff;
    }
    return left.index - right.index;
  });
  return decorated.map((item) => item.entry);
}

function todoEntryMatches(entry, filter, query) {
  const task = entry.task;
  if (filter === 'open' && task.completed) return false;
  if (filter === 'done' && !task.completed) return false;
  if (filter === 'today' && (task.completed || todoDueDate(task) !== todoToday())) return false;
  if (query && !entry.raw.toLowerCase().includes(query)) return false;
  return true;
}

function todoViewNodes(entries, settings, query) {
  const tree = buildTodoTree(entries);
  const sortSiblings = (list) => sortTodoEntries(list, settings.sort);
  const roots = sortSiblings(tree.roots);
  const childrenByLine = new Map();
  tree.childrenOf.forEach((list, line) => {
    childrenByLine.set(line, sortSiblings(list));
  });

  if (!state.todoCollapsed) state.todoCollapsed = new Set();
  const activeIds = new Set();
  tree.entries.forEach((entry) => {
    const children = tree.childrenOf.get(entry.line) || [];
    if (!children.length) return;
    const id = todoTaskId(entry.task);
    if (id) activeIds.add(id);
  });
  Array.from(state.todoCollapsed).forEach((id) => {
    if (!activeIds.has(id)) state.todoCollapsed.delete(id);
  });

  const todayVisible = new Set();
  if (settings.filter === 'today') {
    const today = todoToday();
    const addAncestors = (line) => {
      let parentLine = tree.parentOf.get(line);
      while (parentLine != null && !todayVisible.has(parentLine)) {
        todayVisible.add(parentLine);
        parentLine = tree.parentOf.get(parentLine);
      }
    };
    const addDescendants = (line) => {
      const stack = (tree.childrenOf.get(line) || []).map((child) => child.line);
      const seen = new Set();
      while (stack.length) {
        const current = stack.pop();
        if (seen.has(current)) continue;
        seen.add(current);
        todayVisible.add(current);
        (tree.childrenOf.get(current) || []).forEach((child) => stack.push(child.line));
      }
    };
    tree.entries.forEach((entry) => {
      if (entry.task.completed) return;
      const due = todoDueDate(entry.task);
      if (!due || due > today) return;
      todayVisible.add(entry.line);
      addAncestors(entry.line);
      addDescendants(entry.line);
    });
  }

  const nodes = [];
  const visit = (entry, depth, visibleParentLine) => {
    const matched =
      settings.filter === 'today'
        ? todayVisible.has(entry.line) &&
          !entry.task.completed &&
          (!query || entry.raw.toLowerCase().includes(query))
        : todoEntryMatches(entry, settings.filter, query);
    const children = childrenByLine.get(entry.line) || [];
    const hasChildren = children.length > 0;
    const id = hasChildren ? todoTaskId(entry.task) : null;
    const collapsed = !!(hasChildren && id && state.todoCollapsed.has(id));
    if (matched) {
      nodes.push({
        entry,
        depth,
        parentLine: visibleParentLine,
        hasChildren,
        childCount: children.length,
        id,
        collapsed,
      });
      if (collapsed) return;
      children.forEach((child) => visit(child, depth + 1, entry.line));
    } else {
      children.forEach((child) => visit(child, depth, visibleParentLine));
    }
  };
  roots.forEach((entry) => visit(entry, 0, null));
  return { tree, nodes };
}

function makeTodoSvg(pathData, viewBox) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox || '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', pathData);
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function autoSizeTodoTextarea(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = Math.max(20, textarea.scrollHeight) + 'px';
}

function resizeTodoTextareas() {
  if (!dom.preview) return;
  dom.preview.querySelectorAll('.todo-text').forEach(autoSizeTodoTextarea);
}

function focusTodoLine(line) {
  if (!state.todoDom) return;
  const row = state.todoDom.list.querySelector(
    '.todo-item[data-todo-line="' + line + '"]'
  );
  const target = row ? row.querySelector('.todo-check') : null;
  if (target) target.focus({ preventScroll: true });
  else if (state.todoDom.addInput) state.todoDom.addInput.focus({ preventScroll: true });
}

function scrollTodoLineIntoView(line) {
  if (!state.todoDom) return;
  window.requestAnimationFrame(() => {
    if (!state.todoDom) return;
    const row = state.todoDom.list.querySelector(
      '.todo-item[data-todo-line="' + line + '"]'
    );
    if (row) row.scrollIntoView({ block: 'nearest' });
  });
}

function makeTodoDateChip(line, field, label, value, ghost) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'todo-chip todo-date-chip' + (ghost ? ' todo-chip-add' : '');
  button.setAttribute('data-todo-action', ghost ? 'add-date' : 'edit-date');
  button.setAttribute('data-todo-field', field);
  button.title = ghost
    ? 'Add ' + label.toLowerCase() + ' date'
    : 'Change ' + label.toLowerCase() + ' date';
  button.setAttribute(
    'aria-label',
    ghost
      ? 'Add ' + label.toLowerCase() + ' date'
      : label + ' date ' + value + ', click to change'
  );
  if (ghost) {
    const placeholder = document.createElement('span');
    placeholder.className = 'todo-date-value';
    placeholder.textContent = '+ ' + label.toLowerCase();
    button.appendChild(placeholder);
    return button;
  }
  const name = document.createElement('span');
  name.className = 'todo-date-label';
  name.textContent = label;
  const date = document.createElement('span');
  date.className = 'todo-date-value';
  date.textContent = value;
  button.append(name, date);
  return button;
}

function makeTodoTagChip(line, token) {
  const kind = todoTokenKind(token);
  const chip = document.createElement('span');
  chip.className = 'todo-chip todo-' + kind + '-chip';
  const colon = token.indexOf(':');
  const keyLower = kind === 'key' && colon > 0 ? token.slice(0, colon).toLowerCase() : '';
  const dateValue = kind === 'key' && colon > 0 ? token.slice(colon + 1) : '';
  const isDateTag = TODO_ISO_DATE_RE.test(dateValue);
  if (keyLower === 'id' || keyLower === 'p') chip.classList.add('todo-relation-chip');
  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'todo-chip-label';
  label.setAttribute('data-todo-action', isDateTag ? 'pick-date' : 'edit-tag');
  label.setAttribute('data-todo-token', token);
  label.title = isDateTag
    ? 'Choose ' + token.slice(0, colon) + ' date \u00b7 Shift-click to edit tag'
    : 'Click to edit';
  if (isDateTag) label.classList.add('todo-chip-date-value');
  if (kind === 'key') {
    const key = document.createElement('span');
    key.className = 'todo-key';
    key.textContent = token.slice(0, colon + 1);
    const value = document.createElement('span');
    value.className = 'todo-value';
    value.textContent = token.slice(colon + 1);
    label.append(key, value);
    if (/^due:/i.test(token)) {
      const today = todoToday();
      if (dateValue < today) chip.classList.add('todo-overdue');
      else if (dateValue === today) chip.classList.add('todo-due-today');
    }
  } else {
    label.textContent = token;
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'todo-chip-remove';
  remove.setAttribute('data-todo-action', 'remove-tag');
  remove.setAttribute('data-todo-token', token);
  remove.title = 'Remove ' + token;
  remove.setAttribute('aria-label', 'Remove ' + token);
  remove.textContent = '\u00d7';
  chip.append(label, remove);
  return chip;
}

function todoFilterToken(input) {
  const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)([^\s]*)$/);
  const token = match ? match[2] : '';
  return { token, start: before.length - token.length, end: caret };
}

function todoMetaChoices(sigil, token) {
  const lower = token.toLowerCase();
  const values = new Set();
  state.todoEntries.forEach(({ task }) => {
    task.meta.forEach((meta) => {
      if (meta[0] === sigil && meta.toLowerCase().startsWith(lower)) values.add(meta);
    });
  });
  return Array.from(values).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );
}

function todoFilterSuggestions(token) {
  if (!token) return [];
  const lower = token.toLowerCase();
  if (token[0] === '@' || token[0] === '+') {
    return todoMetaChoices(token[0], token);
  }
  const values = new Set();
  if (/^[A-Za-z][\w-]*:?$/.test(token)) {
    const keyPrefix = lower.replace(/:$/, '');
    state.todoEntries.forEach(({ task }) => {
      task.meta.forEach((meta) => {
        const colon = meta.indexOf(':');
        if (colon <= 0) return;
        const key = meta.slice(0, colon + 1);
        if (key.toLowerCase().startsWith(keyPrefix)) values.add(key);
      });
    });
  }
  return Array.from(values).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );
}

function hideTodoSuggestions() {
  if (!state.todoDom) return;
  if (state.todoDom.suggestions) state.todoDom.suggestions.hidden = true;
  if (state.todoDom.search) state.todoDom.search.setAttribute('aria-expanded', 'false');
}

function setTodoSuggestActive(items, index) {
  items.forEach((item, position) => item.classList.toggle('is-active', position === index));
  if (items[index]) items[index].scrollIntoView({ block: 'nearest' });
}

function renderTodoSuggestBox(box, values, onPick, activeFirst) {
  box.replaceChildren();
  if (!values.length) return false;
  const markFirst = activeFirst !== false;
  values.slice(0, 12).forEach((value, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'todo-suggest-item' + (markFirst && index === 0 ? ' is-active' : '');
    item.setAttribute('role', 'option');
    item.setAttribute('data-value', value);
    item.textContent = value;
    item.addEventListener('mousedown', (event) => event.preventDefault());
    item.addEventListener('click', () => onPick(value));
    box.appendChild(item);
  });
  return true;
}

function todoTagTypeFor(token) {
  const raw = String(token == null ? '' : token).trim();
  if (raw.startsWith('@')) return '@';
  if (raw.startsWith('+')) return '+';
  if (raw.includes(':') || /^[A-Za-z][\w-]*:?$/.test(raw)) return 'key';
  return '';
}

function todoTagSuggestions(token, options) {
  const opts = options || {};
  const raw = String(token == null ? '' : token).trim();
  if (/\s/.test(raw)) return [];
  const showAll = opts.all === true;
  const lower = showAll ? '' : raw.toLowerCase();
  const type = todoTagTypeFor(raw) || opts.fallbackType || '';
  const values = new Set();
  state.todoEntries.forEach(({ task }) => {
    task.meta.forEach((meta) => {
      const metaType = todoTagTypeFor(meta);
      if (type && metaType !== type) return;
      const metaLower = meta.toLowerCase();
      if (!lower || metaLower.startsWith(lower)) values.add(meta);
      const colon = meta.indexOf(':');
      if (!showAll && type === 'key' && !lower.includes(':') && colon > 0) {
        const key = meta.slice(0, colon + 1);
        if (key.toLowerCase().startsWith(lower)) values.add(key);
      }
    });
  });
  return Array.from(values)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    .slice(0, 12);
}

function setupTodoTagSuggestions(input, box, onPick, fallbackType) {
  const hide = () => {
    box.hidden = true;
    input.setAttribute('aria-expanded', 'false');
  };
  const update = (showAll) => {
    const raw = input.value;
    const category = todoTagTypeFor(raw) || fallbackType || '';
    const token = showAll ? category : raw;
    const values = todoTagSuggestions(token, {
      all: showAll === true,
      fallbackType,
    });
    if (
      !renderTodoSuggestBox(
        box,
        values,
        (value) => {
          hide();
          onPick(value);
        },
        showAll !== true
      )
    ) {
      hide();
      return;
    }
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  };
  const handleKeyDown = (event) => {
    const items = box.hidden ? [] : Array.from(box.querySelectorAll('.todo-suggest-item'));
    if (!items.length) return false;
    let index = items.findIndex((item) => item.classList.contains('is-active'));
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = index === -1 ? 0 : (index + 1) % items.length;
      setTodoSuggestActive(items, next);
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const next = index === -1 ? items.length - 1 : (index - 1 + items.length) % items.length;
      setTodoSuggestActive(items, next);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (index === -1) return false;
      event.preventDefault();
      const value = items[index].getAttribute('data-value') || '';
      hide();
      onPick(value);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hide();
      return true;
    }
    return false;
  };
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.addEventListener('input', () => update(false));
  input.addEventListener('click', () => update(true));
  input.addEventListener('focus', () => update(true));
  input.addEventListener('blur', () => window.setTimeout(hide, 0));
  return { update, hide, handleKeyDown };
}

function updateTodoSuggestions() {
  if (!state.todoDom || !state.todoDom.suggestions || !state.todoDom.search) return;
  const input = state.todoDom.search;
  const box = state.todoDom.suggestions;
  const values = todoFilterSuggestions(todoFilterToken(input).token);
  if (!renderTodoSuggestBox(box, values, applyTodoSuggestion)) {
    hideTodoSuggestions();
    return;
  }
  box.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

function applyTodoSuggestion(value) {
  if (!value || !state.todoDom || !state.todoDom.search) return;
  const search = state.todoDom.search;
  const token = todoFilterToken(search);
  const suffix = value.endsWith(':') ? '' : ' ';
  const next = search.value.slice(0, token.start) + value + suffix + search.value.slice(token.end);
  search.value = next;
  const position = token.start + value.length + suffix.length;
  try {
    search.setSelectionRange(position, position);
  } catch (e) {}
  state.todoQuery = next;
  renderTodoList();
  hideTodoSuggestions();
  search.focus({ preventScroll: true });
}

function hideTodoAddSuggestions() {
  if (!state.todoDom) return;
  if (state.todoDom.addSuggestions) state.todoDom.addSuggestions.hidden = true;
  if (state.todoDom.addInput) state.todoDom.addInput.setAttribute('aria-expanded', 'false');
}

function updateTodoAddSuggestions() {
  if (!state.todoDom || !state.todoDom.addSuggestions || !state.todoDom.addInput) return;
  const input = state.todoDom.addInput;
  const box = state.todoDom.addSuggestions;
  const token = todoFilterToken(input).token;
  const values =
    token[0] === '@' || token[0] === '+' ? todoMetaChoices(token[0], token) : [];
  if (!renderTodoSuggestBox(box, values, applyTodoAddSuggestion)) {
    hideTodoAddSuggestions();
    return;
  }
  box.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

function applyTodoAddSuggestion(value) {
  if (!value || !state.todoDom || !state.todoDom.addInput) return;
  const input = state.todoDom.addInput;
  const token = todoFilterToken(input);
  const suffix = ' ';
  const next =
    input.value.slice(0, token.start) + value + suffix + input.value.slice(token.end);
  input.value = next;
  const position = token.start + value.length + suffix.length;
  try {
    input.setSelectionRange(position, position);
  } catch (e) {}
  state.todoDraft = next;
  if (state.todoDom.addButton) state.todoDom.addButton.disabled = !next.trim();
  hideTodoAddSuggestions();
  input.focus({ preventScroll: true });
}

function buildTodoHeader() {
  const header = document.createElement('header');
  header.className = 'todo-head';

  const titleRow = document.createElement('div');
  titleRow.className = 'todo-title-row';
  const title = document.createElement('h1');
  title.className = 'todo-title';
  title.textContent = 'Todo.txt';
  const summary = document.createElement('p');
  summary.className = 'todo-summary';
  titleRow.append(title, summary);

  const toolbar = document.createElement('div');
  toolbar.className = 'todo-toolbar';

  const tabs = document.createElement('div');
  tabs.className = 'todo-tabs';
  tabs.setAttribute('role', 'tablist');
  const tabButtons = {};
  const tabCounts = {};
  [
    ['open', 'Open tasks'],
    ['today', 'Today'],
    ['done', 'Done'],
    ['all', 'All'],
  ].forEach(([value, label]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'todo-tab';
    button.setAttribute('role', 'tab');
    button.setAttribute('data-todo-filter', value);
    button.textContent = label;
    const count = document.createElement('span');
    count.className = 'todo-tab-count';
    count.textContent = '0';
    button.appendChild(count);
    button.addEventListener('click', () => {
      const settings = todoSettings();
      settings.filter = value;
      saveTodoSettings();
      renderTodoList();
    });
    tabButtons[value] = button;
    tabCounts[value] = count;
    tabs.appendChild(button);
  });

  const tools = document.createElement('div');
  tools.className = 'todo-tools';

  const searchWrap = document.createElement('div');
  searchWrap.className = 'todo-search-wrap';
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'todo-search';
  search.placeholder = 'Filter tasks\u2026';
  search.value = state.todoQuery;
  search.setAttribute('aria-label', 'Filter tasks');
  search.setAttribute('aria-autocomplete', 'list');
  search.autocomplete = 'off';
  search.spellcheck = false;
  const suggestions = document.createElement('div');
  suggestions.className = 'todo-suggest';
  suggestions.setAttribute('role', 'listbox');
  suggestions.setAttribute('aria-label', 'Filter suggestions');
  suggestions.hidden = true;
  search.addEventListener('input', () => {
    state.todoQuery = search.value;
    renderTodoList();
    updateTodoSuggestions();
  });
  search.addEventListener('click', updateTodoSuggestions);
  search.addEventListener('focus', updateTodoSuggestions);
  search.addEventListener('blur', () => {
    window.setTimeout(hideTodoSuggestions, 0);
  });
  search.addEventListener('keydown', (event) => {
    const items = suggestions.hidden
      ? []
      : Array.from(suggestions.querySelectorAll('.todo-suggest-item'));
    if (!items.length) return;
    let index = items.findIndex((item) => item.classList.contains('is-active'));
    if (index === -1) index = 0;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setTodoSuggestActive(items, (index + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setTodoSuggestActive(items, (index - 1 + items.length) % items.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      applyTodoSuggestion(items[index].getAttribute('data-value'));
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hideTodoSuggestions();
    }
  });
  searchWrap.append(search, suggestions);

  const sort = document.createElement('select');
  sort.className = 'todo-sort';
  sort.setAttribute('aria-label', 'Sort tasks');
  [
    ['file', 'File order'],
    ['priority', 'Priority'],
    ['due', 'Due date'],
    ['newest', 'Newest first'],
    ['oldest', 'Oldest first'],
    ['alpha', 'A\u2013Z'],
  ].forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    sort.appendChild(option);
  });
  sort.value = todoSettings().sort;
  sort.addEventListener('change', () => {
    todoSettings().sort = sort.value;
    saveTodoSettings();
    renderTodoList();
  });

  tools.append(searchWrap, sort);
  toolbar.append(tabs, tools);
  header.append(titleRow, toolbar);

  state.todoDom = Object.assign(state.todoDom || {}, {
    header,
    summary,
    tabs: tabButtons,
    tabCounts,
    search,
    suggestions,
    sort,
  });
  return header;
}

function buildTodoAddForm() {
  const form = document.createElement('form');
  form.className = 'todo-add';
  form.setAttribute('autocomplete', 'off');

  const plus = document.createElement('span');
  plus.className = 'todo-add-plus';
  plus.setAttribute('aria-hidden', 'true');
  plus.textContent = '+';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-add-input';
  input.placeholder = 'Add a task\u2026';
  input.setAttribute('aria-label', 'New task');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = state.todoDraft;

  const suggestions = document.createElement('div');
  suggestions.className = 'todo-suggest';
  suggestions.setAttribute('role', 'listbox');
  suggestions.setAttribute('aria-label', 'Existing projects and contexts');
  suggestions.hidden = true;

  const field = document.createElement('div');
  field.className = 'todo-add-field';
  field.append(input, suggestions);

  input.addEventListener('input', () => {
    state.todoDraft = input.value;
    addButton.disabled = !input.value.trim();
    maybeOpenTodoTypedDatePicker(input);
    updateTodoAddSuggestions();
  });
  input.addEventListener('click', updateTodoAddSuggestions);
  input.addEventListener('focus', updateTodoAddSuggestions);
  input.addEventListener('blur', () => {
    window.setTimeout(hideTodoAddSuggestions, 0);
  });
  input.addEventListener('keydown', (event) => {
    const items = suggestions.hidden
      ? []
      : Array.from(suggestions.querySelectorAll('.todo-suggest-item'));
    if (items.length) {
      let index = items.findIndex((item) => item.classList.contains('is-active'));
      if (index === -1) index = 0;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setTodoSuggestActive(items, (index + 1) % items.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setTodoSuggestActive(items, (index - 1 + items.length) % items.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        applyTodoAddSuggestion(items[index].getAttribute('data-value'));
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hideTodoAddSuggestions();
        return;
      }
    }
    if (event.key === 'Escape') {
      input.value = '';
      state.todoDraft = '';
      addButton.disabled = true;
      hideTodoAddSuggestions();
    }
  });

  const addButton = document.createElement('button');
  addButton.type = 'submit';
  addButton.className = 'todo-add-btn';
  addButton.textContent = 'Add';
  addButton.disabled = !input.value.trim();

  form.append(plus, field, addButton);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    addTodoTask();
  });

  state.todoDom = Object.assign(state.todoDom || {}, {
    addForm: form,
    addInput: input,
    addSuggestions: suggestions,
    addButton,
  });
  return form;
}

function renderTodoPreview(source) {
  closeTodoDatePicker(false);
  state.taskMap = [];
  state.todoEntries = parseTodoSource(source);
  const previousScroll = state.todoDom && state.todoDom.scroll
    ? state.todoDom.scroll.scrollTop
    : 0;
  state.todoDom = null;

  const view = document.createElement('div');
  view.className = 'todo-view';

  const fixed = document.createElement('div');
  fixed.className = 'todo-fixed i18n-ui';
  fixed.append(buildTodoHeader(), buildTodoAddForm());

  const scroll = document.createElement('div');
  scroll.className = 'todo-scroll';

  const hint = document.createElement('p');
  hint.className = 'todo-hint i18n-ui';
  hint.textContent =
    'Type (A) for priority, +project, @context or key:value like due:2026-12-31. ' +
    'Editing a chip or typing @, + or a key suggests existing tags. Click a chip to change it. ' +
    'Use + on a task to add a subtask; parents get id:N and subtasks get p:N.';
  scroll.appendChild(hint);

  const list = document.createElement('ul');
  list.className = 'todo-list';
  scroll.appendChild(list);
  state.todoDom.list = list;
  state.todoDom.scroll = scroll;

  view.append(fixed, scroll);
  dom.preview.replaceChildren(view);

  if (state.resetScroll) {
    scroll.scrollTop = 0;
    state.resetScroll = false;
    state.pendingPreviewScroll = null;
  } else if (state.pendingPreviewScroll != null) {
    scroll.scrollTop = state.pendingPreviewScroll;
    state.pendingPreviewScroll = null;
  } else {
    scroll.scrollTop = previousScroll;
  }
  dom.previewPane.scrollTop = 0;

  renderTodoList();
  updateStats();
}

function renderTodoList() {
  if (!state.todoDom || !state.todoDom.list) return;
  const entries = state.todoEntries;
  const stats = todoSummary(entries);

  const settings = todoSettings();
  if (state.todoDom.sort) state.todoDom.sort.value = settings.sort;
  Object.entries(state.todoDom.tabs).forEach(([key, button]) => {
    button.classList.toggle('is-active', settings.filter === key);
    button.setAttribute('aria-selected', String(settings.filter === key));
  });
  state.todoDom.tabCounts.open.textContent = String(stats.open);
  state.todoDom.tabCounts.today.textContent = String(stats.dueToday + stats.overdue);
  state.todoDom.tabCounts.done.textContent = String(stats.done);
  state.todoDom.tabCounts.all.textContent = String(stats.total);

  const parts = [stats.open + ' open', stats.done + ' done'];
  if (stats.overdue) parts.push(stats.overdue + ' overdue');
  else if (stats.dueToday) parts.push(stats.dueToday + ' due today');
  state.todoDom.summary.textContent = stats.total ? parts.join(' \u00b7 ') : 'No tasks yet';
  state.todoDom.summary.classList.toggle('has-overdue', stats.overdue > 0);

  const query = state.todoQuery.trim().toLowerCase();
  const { nodes } = todoViewNodes(entries, settings, query);

  const fragment = document.createDocumentFragment();
  if (!nodes.length) {
    const empty = document.createElement('li');
    empty.className = 'todo-empty i18n-ui';
    empty.textContent = entries.length
      ? settings.filter === 'today'
        ? 'No tasks due today.'
        : 'No tasks match this view.'
      : 'No tasks yet \u2014 add your first one above.';
    fragment.appendChild(empty);
  } else {
    nodes.forEach((node) => fragment.appendChild(makeTodoRow(node)));
  }
  state.todoDom.list.replaceChildren(fragment);
  state.todoDom.list.querySelectorAll('.todo-text').forEach(autoSizeTodoTextarea);

  if (state.todoFocusLine != null) {
    const line = state.todoFocusLine;
    state.todoFocusLine = null;
    focusTodoLine(line);
  }
}

function makeTodoRow(node) {
  const entry = node.entry;
  const task = entry.task;
  const depth = node.depth || 0;
  const row = document.createElement('li');
  row.className =
    'todo-item' + (task.completed ? ' is-done' : '') + (depth > 0 ? ' is-subtask' : '');
  row.setAttribute('data-todo-line', String(entry.line));
  row.setAttribute('data-todo-depth', String(depth));
  row.style.setProperty('--todo-depth', String(depth));

  const drag = document.createElement('button');
  drag.type = 'button';
  drag.className = 'todo-drag';
  drag.setAttribute('aria-label', 'Drag to reorder task');
  const reorderable = todoSettings().sort === 'file';
  drag.draggable = reorderable;
  drag.classList.toggle('is-disabled', !reorderable);
  drag.title = reorderable
    ? 'Drag to reorder, or use \u2191 and \u2193'
    : 'Switch to File order to reorder tasks';
  drag.appendChild(
    makeTodoSvg(
      'M5.4 4.5h.01M8.6 4.5h.01M5.4 8h.01M8.6 8h.01M5.4 11.5h.01M8.6 11.5h.01',
      '0 0 14 16'
    )
  );
  drag.addEventListener('keydown', (event) => {
    if (!reorderable) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    reorderTodoAdjacent(entry.line, event.key === 'ArrowUp' ? -1 : 1);
  });
  if (!reorderable) {
    drag.addEventListener('click', () => {
      const settings = todoSettings();
      if (settings.sort === 'file') return;
      settings.sort = 'file';
      saveTodoSettings();
      renderTodoList();
      showToast('Switched to File order — drag tasks to reorder', '', 1600);
    });
  }

  let toggle;
  if (node.hasChildren) {
    toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'todo-collapse';
    toggle.setAttribute('data-todo-action', 'toggle-subtasks');
    toggle.setAttribute('data-todo-id', node.id || '');
    toggle.setAttribute('aria-expanded', String(!node.collapsed));
    toggle.title = node.collapsed ? 'Expand subtasks' : 'Collapse subtasks';
    toggle.setAttribute(
      'aria-label',
      node.collapsed ? 'Expand subtasks' : 'Collapse subtasks'
    );
    toggle.appendChild(makeTodoSvg('M6 3.5 10 8l-4 4.5', '0 0 16 16'));
  } else {
    toggle = document.createElement('span');
    toggle.className = 'todo-collapse-spacer';
    toggle.setAttribute('aria-hidden', 'true');
  }

  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'todo-check';
  check.setAttribute('data-todo-action', 'toggle');
  check.setAttribute('aria-pressed', String(task.completed));
  check.setAttribute(
    'aria-label',
    task.completed ? 'Mark task incomplete' : 'Mark task complete'
  );
  check.title = task.completed ? 'Mark incomplete' : 'Mark complete';
  check.appendChild(makeTodoSvg('M3.5 8.6 6.4 11.5 12.8 4.7', '0 0 16 16'));

  const priority = document.createElement('select');
  priority.className = 'todo-priority';
  priority.setAttribute('data-todo-field', 'priority');
  priority.setAttribute('aria-label', 'Priority');
  priority.title = 'Priority';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = '\u2013';
  priority.appendChild(none);
  for (let code = 65; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const option = document.createElement('option');
    option.value = letter;
    option.textContent = letter;
    priority.appendChild(option);
  }
  priority.value = task.priority || '';
  if (task.priority) priority.classList.add('pri-' + task.priority);

  const body = document.createElement('div');
  body.className = 'todo-body';

  const main = document.createElement('div');
  main.className = 'todo-main';

  const text = document.createElement('textarea');
  text.className = 'todo-text';
  text.rows = 1;
  text.value = task.text;
  text.placeholder = 'Task description';
  text.setAttribute('aria-label', 'Task description');
  text.spellcheck = true;
  text.addEventListener('input', () => {
    autoSizeTodoTextarea(text);
    setTodoText(entry.line, task, text.value);
    maybeOpenTodoTypedDatePicker(text);
  });
  text.addEventListener('focus', () => cancelTodoTextCommit());
  text.addEventListener('blur', () => scheduleTodoTextCommit());
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      text.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelTodoTextCommit();
      if (text.value !== task.text) {
        text.value = task.text;
        autoSizeTodoTextarea(text);
        setTodoText(entry.line, task, task.text);
      }
      text.blur();
    }
  });

  const actions = document.createElement('div');
  actions.className = 'todo-actions';
  const addSubtask = document.createElement('button');
  addSubtask.type = 'button';
  addSubtask.className = 'todo-icon-btn todo-add-subtask';
  addSubtask.setAttribute('data-todo-action', 'add-subtask');
  addSubtask.title = 'Add subtask';
  addSubtask.setAttribute('aria-label', 'Add subtask');
  addSubtask.appendChild(makeTodoSvg('M8 3.5v9M3.5 8h9', '0 0 16 16'));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'todo-icon-btn todo-delete';
  remove.setAttribute('data-todo-action', 'delete');
  remove.title = 'Delete task';
  remove.setAttribute('aria-label', 'Delete task');
  remove.appendChild(
    makeTodoSvg(
      'M3 4.5h10M6.2 4.5V3.4c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.1M5 4.5l.6 8.1c0 .5.4.9.9.9h3c.5 0 .9-.4.9-.9L11 4.5M6.8 7v3.7M9.2 7v3.7',
      '0 0 16 16'
    )
  );
  actions.append(addSubtask, remove);

  main.append(text, actions);
  body.appendChild(main);

  const meta = document.createElement('div');
  meta.className = 'todo-meta';
  if (task.completed) {
    meta.appendChild(
      task.completionDate
        ? makeTodoDateChip(entry.line, 'completionDate', 'Completed', task.completionDate, false)
        : makeTodoDateChip(entry.line, 'completionDate', 'Completed', '', true)
    );
  }
  if (task.creationDate) {
    meta.appendChild(
      makeTodoDateChip(entry.line, 'creationDate', 'Created', task.creationDate, false)
    );
  } else {
    meta.appendChild(
      makeTodoDateChip(entry.line, 'creationDate', 'Created', '', true)
    );
  }
  task.meta.forEach((token) => meta.appendChild(makeTodoTagChip(entry.line, token)));

  const addTag = document.createElement('button');
  addTag.type = 'button';
  addTag.className = 'todo-chip todo-chip-add';
  addTag.setAttribute('data-todo-action', 'add-tag');
  addTag.title = 'Add a project, context or key:value tag';
  addTag.textContent = '+ tag';
  meta.appendChild(addTag);
  body.appendChild(meta);

  row.append(drag, toggle, check, priority, body);
  return row;
}

function todoLineTask(line) {
  if (!editor) return null;
  const raw = editor.getLine(line);
  if (raw == null) return null;
  const task = parseTodoTask(raw);
  return task ? { raw, task } : null;
}

function writeTodoLine(line, next) {
  if (!editor) return false;
  const raw = editor.getLine(line);
  if (raw == null || raw === next) return false;
  state.todoSuppressRender = true;
  editor.replaceRange(next, { line, ch: 0 }, { line, ch: raw.length });
  state.todoSuppressRender = false;
  requestImmediateTodoSave();
  return true;
}

function updateTodoLine(line, mutate) {
  const found = todoLineTask(line);
  if (!found) return false;
  mutate(found.task);
  return writeTodoLine(line, serializeTodoTask(found.task));
}

function writeTodoDocumentLines(lines, focusLine) {
  if (!editor) return false;
  const next = lines.join('\n');
  if (next === editor.getValue()) return false;
  const last = editor.lastLine();
  const lastLength = (editor.getLine(last) || '').length;
  state.todoSuppressRender = true;
  editor.replaceRange(next, { line: 0, ch: 0 }, { line: last, ch: lastLength });
  state.todoSuppressRender = false;
  requestImmediateTodoSave();
  if (focusLine !== undefined) state.todoFocusLine = focusLine;
  refreshTodoList();
  return true;
}

function moveTodoTask(fromLine, targetLine, after) {
  if (!editor || fromLine === targetLine) return false;
  const lines = editor.getValue().split('\n');
  const entries = parseTodoSource(lines.join('\n'));
  const tree = buildTodoTree(entries);
  if (!tree.byLine.has(fromLine) || !tree.byLine.has(targetLine)) return false;
  const movedLines = new Set(todoSubtreeLines(tree, fromLine));
  if (movedLines.has(targetLine)) return false;

  const movedItems = [];
  const remaining = [];
  lines.forEach((text, line) => {
    const item = { text, line };
    if (movedLines.has(line)) movedItems.push(item);
    else remaining.push(item);
  });
  const targetIndex = remaining.findIndex((item) => item.line === targetLine);
  if (targetIndex === -1) return false;
  const insertAt = after ? targetIndex + 1 : targetIndex;
  const nextItems = remaining
    .slice(0, insertAt)
    .concat(movedItems, remaining.slice(insertAt));
  const next = nextItems.map((item) => item.text).join('\n');
  if (next === editor.getValue()) return false;

  const newLine = nextItems.findIndex((item) => item.line === fromLine);
  state.todoFocusLine = newLine >= 0 ? newLine : null;
  writeTodoDocumentLines(
    nextItems.map((item) => item.text),
    state.todoFocusLine
  );
  showToast('Task reordered', '', 1200);
  return true;
}

function reorderTodoAdjacent(line, delta) {
  const settings = todoSettings();
  const query = state.todoQuery.trim().toLowerCase();
  const { tree, nodes } = todoViewNodes(state.todoEntries, settings, query);
  const index = nodes.findIndex((node) => node.entry.line === line);
  if (index === -1) return;
  const parentLine = tree.parentOf.get(line) ?? null;
  let next = index + delta;
  while (next >= 0 && next < nodes.length) {
    const candidate = nodes[next];
    const candidateParent = tree.parentOf.get(candidate.entry.line) ?? null;
    if (candidateParent === parentLine) {
      moveTodoTask(line, candidate.entry.line, delta > 0);
      return;
    }
    next += delta;
  }
}

let todoDrag = null;

function clearTodoDropTargets() {
  if (!state.todoDom || !state.todoDom.list) return;
  state.todoDom.list.querySelectorAll('.drop-before, .drop-after').forEach((row) => {
    row.classList.remove('drop-before', 'drop-after');
  });
}

function handleTodoDragStart(event) {
  if (state.kind !== 'todo') return;
  const handle = event.target.closest('.todo-drag');
  if (!handle || handle.classList.contains('is-disabled')) return;
  const row = handle.closest('.todo-item');
  const line = Number(row && row.getAttribute('data-todo-line'));
  if (!Number.isInteger(line)) return;
  todoDrag = { line, row };
  row.classList.add('is-dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(line));
  }
}

function handleTodoDragOver(event) {
  if (!todoDrag) return;
  const row = event.target.closest('.todo-item');
  if (!row || row === todoDrag.row) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  const rect = row.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  clearTodoDropTargets();
  row.classList.add(after ? 'drop-after' : 'drop-before');
}

function handleTodoDrop(event) {
  if (!todoDrag) return;
  const row = event.target.closest('.todo-item');
  if (!row) return;
  event.preventDefault();
  const rect = row.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  const targetLine = Number(row.getAttribute('data-todo-line'));
  const fromLine = todoDrag.line;
  todoDrag = null;
  clearTodoDropTargets();
  if (!Number.isInteger(targetLine)) return;
  moveTodoTask(fromLine, targetLine, after);
}

function handleTodoDragEnd() {
  if (todoDrag && todoDrag.row) todoDrag.row.classList.remove('is-dragging');
  todoDrag = null;
  clearTodoDropTargets();
}

function refreshTodoList() {
  if (!editor || state.kind !== 'todo') return;
  state.todoEntries = parseTodoSource(editor.getValue());
  renderTodoList();
  updateStats();
}

function setTodoText(line, snapshot, value) {
  // Use the metadata captured when the row was rendered: typed text may
  // contain brand-new `+project` / `@context` words that only become tags
  // when editing finishes. Re-parsing on every keystroke would duplicate them.
  const task = {
    completed: snapshot.completed,
    completionDate: snapshot.completionDate,
    priority: snapshot.priority,
    creationDate: snapshot.creationDate,
    meta: snapshot.meta.slice(),
    text: String(value == null ? '' : value).replace(/\s+/g, ' ').trim(),
  };
  writeTodoLine(line, serializeTodoTask(task));
}

let todoTextCommitTimer = null;
function cancelTodoTextCommit() {
  if (todoTextCommitTimer !== null) {
    clearTimeout(todoTextCommitTimer);
    todoTextCommitTimer = null;
  }
}

function scheduleTodoTextCommit() {
  cancelTodoTextCommit();
  todoTextCommitTimer = setTimeout(() => {
    todoTextCommitTimer = null;
    if (state.kind !== 'todo' || !editor) return;
    if (todoDatePicker) {
      // The calendar is open for this task; rebuilding the list would remove
      // its anchor. The value is already written to the editor.
      state.todoEntries = parseTodoSource(editor.getValue());
      updateStats();
      return;
    }
    const active = document.activeElement;
    const list = state.todoDom && state.todoDom.list;
    if (active && list && list.contains(active)) {
      // Focus already moved to another control on the list. Re-rendering now
      // would destroy it; the next list refresh will pick up the chips.
      state.todoEntries = parseTodoSource(editor.getValue());
      updateStats();
      return;
    }
    refreshTodoList();
  }, 0);
}

function setTodoFilter(filter) {
  const next = ['open', 'today', 'done', 'all'].includes(filter) ? filter : 'open';
  todoSettings().filter = next;
  saveTodoSettings();
  renderTodoList();
}

function toggleTodoComplete(line) {
  let completed = false;
  updateTodoLine(line, (task) => {
    if (task.completed) {
      task.completed = false;
      task.completionDate = null;
    } else {
      task.completed = true;
      task.completionDate = todoToday();
    }
    completed = task.completed;
  });
  const filter = todoSettings().filter;
  const disappears =
    ((filter === 'open' || filter === 'today') && completed) ||
    (filter === 'done' && !completed);
  let focusLine = line;
  if (disappears) {
    const row =
      state.todoDom &&
      state.todoDom.list.querySelector('.todo-item[data-todo-line="' + line + '"]');
    const sibling =
      row && (row.nextElementSibling || row.previousElementSibling);
    focusLine =
      sibling && sibling.classList.contains('todo-item')
        ? Number(sibling.getAttribute('data-todo-line'))
        : -1;
  }
  state.todoFocusLine = focusLine;
  refreshTodoList();
}

function deleteTodoLine(line) {
  if (!editor) return;
  const lines = editor.getValue().split('\n');
  const entries = parseTodoSource(lines.join('\n'));
  if (!entries.some((entry) => entry.line === line)) return;
  lines.splice(line, 1);
  const reconciled = reconcileTodoLines(lines);
  const focusLine = reconciled.length ? Math.min(line, reconciled.length - 1) : null;
  writeTodoDocumentLines(reconciled, focusLine);
  showToast('Task deleted', '', 1500);
}

function addTodoTask() {
  const input = state.todoDom && state.todoDom.addInput;
  if (!input) return;
  const raw = input.value.trim();
  if (!raw) return;
  const task = parseTodoTask(raw);
  if (!task) return;
  if (task.completed) {
    if (!task.completionDate) task.completionDate = todoToday();
  } else if (!task.creationDate) {
    task.creationDate = todoToday();
  }
  const lines = editor.getValue().split('\n');
  const last = lines.length - 1;
  const lastText = lines[last] || '';
  const newLine = lastText.length ? lines.length : last;
  if (lastText.length) lines.push(serializeTodoTask(task));
  else lines[last] = serializeTodoTask(task);
  const reconciled = reconcileTodoLines(lines);
  input.value = '';
  state.todoDraft = '';
  hideTodoAddSuggestions();
  if (state.todoDom.addButton) state.todoDom.addButton.disabled = true;
  writeTodoDocumentLines(reconciled, newLine);
  if (newLine != null) scrollTodoLineIntoView(newLine);
  input.focus({ preventScroll: true });
}

function addTodoSubtask(parentLine, raw) {
  if (!editor) return null;
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;
  const lines = editor.getValue().split('\n');
  const entries = parseTodoSource(lines.join('\n'));
  const parent = entries.find((entry) => entry.line === parentLine);
  if (!parent) return null;
  const child = parseTodoTask(text);
  if (!child) return null;
  const tree = buildTodoTree(entries);
  const used = todoUsedIds(entries);
  let parentId = todoTaskId(parent.task);
  if (parentId) {
    used.add(parentId);
  } else {
    parentId = takeNextTodoId(used);
  }
  if (setTodoMetaKey(parent.task, 'id', parentId)) {
    lines[parentLine] = serializeTodoTask(parent.task);
  }
  if (child.completed) {
    if (!child.completionDate) child.completionDate = todoToday();
  } else if (!child.creationDate) {
    child.creationDate = todoToday();
  }
  setTodoMetaKey(child, 'p', parentId);
  const afterLine = Math.max(...todoSubtreeLines(tree, parentLine));
  const newLine = afterLine + 1;
  lines.splice(newLine, 0, serializeTodoTask(child));
  const reconciled = reconcileTodoLines(lines);
  if (state.todoCollapsed) state.todoCollapsed.delete(parentId);
  state.todoFocusLine = newLine;
  writeTodoDocumentLines(reconciled, newLine);
  scrollTodoLineIntoView(newLine);
  return newLine;
}

function openTodoSubtaskForm(row, line, depth) {
  if (!state.todoDom || !state.todoDom.list) return;
  state.todoDom.list.querySelectorAll('.todo-subadd').forEach((el) => el.remove());
  const item = document.createElement('li');
  item.className = 'todo-subadd i18n-ui';
  item.style.setProperty('--todo-depth', String(depth + 1));
  const form = document.createElement('form');
  form.className = 'todo-subadd-form';
  form.setAttribute('autocomplete', 'off');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-subadd-input';
  input.placeholder = 'Add a subtask\u2026';
  input.setAttribute('aria-label', 'New subtask');
  input.autocomplete = 'off';
  input.spellcheck = false;
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'todo-add-btn';
  submit.textContent = 'Add';
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) {
      input.focus({ preventScroll: true });
      return;
    }
    const added = addTodoSubtask(line, value);
    if (added == null && item.isConnected) input.focus({ preventScroll: true });
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (line != null) state.todoFocusLine = line;
    refreshTodoList();
  });
  form.append(input, submit);
  item.appendChild(form);
  row.after(item);
  item.scrollIntoView({ block: 'nearest' });
  input.focus({ preventScroll: true });
}

function normalizeTodoTagInput(value) {
  const words = String(value == null ? '' : value).trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const token = words[0];
  if (token[0] === '+' || token[0] === '@') return token.length > 1 ? token : '';
  if (/^(?:https?|ftp|file|mailto):/i.test(token)) return '';
  if (/^[^\s:]+:$/.test(token) && TODO_DATE_KEYS.has(token.slice(0, -1).toLowerCase())) {
    // An incomplete date key is not a tag; it belongs to the calendar picker.
    return '';
  }
  if (/^[^\s:]+:[^\s]+$/.test(token)) return token;
  return '@' + token;
}

function replaceTodoMeta(task, oldToken, newToken) {
  const index = task.meta.indexOf(oldToken);
  if (!newToken) {
    if (index !== -1) task.meta.splice(index, 1);
  } else if (index !== -1) {
    const existing = task.meta.indexOf(newToken);
    if (existing !== -1 && existing !== index) task.meta.splice(index, 1);
    else task.meta[index] = newToken;
  } else if (task.meta.indexOf(newToken) === -1) {
    task.meta.push(newToken);
  }
}

function applyTodoMetaEdit(line, oldToken, newToken) {
  if (!editor) return;
  const lines = editor.getValue().split('\n');
  const entries = parseTodoSource(lines.join('\n'));
  const target = entries.find((entry) => entry.line === line);
  if (!target) return;
  const oldId = String(oldToken || '').match(/^id:(\d+)$/i);
  const newId = String(newToken || '').match(/^id:(\d+)$/i);
  const oldIdValue = oldId ? String(Number(oldId[1])) : null;
  const newIdValue = newId ? String(Number(newId[1])) : null;
  if (newIdValue) {
    const duplicate = entries.some(
      (entry) => entry.line !== line && todoTaskId(entry.task) === newIdValue
    );
    if (duplicate) {
      state.todoFocusLine = line;
      refreshTodoList();
      showToast('This ID is already in use', 'error', 2000);
      return;
    }
  }
  if (oldIdValue && newIdValue && oldIdValue !== newIdValue) {
    entries.forEach((entry) => {
      if (entry.line === line) return;
      if (todoTaskParentId(entry.task) !== oldIdValue) return;
      if (setTodoMetaKey(entry.task, 'p', newIdValue)) {
        lines[entry.line] = serializeTodoTask(entry.task);
      }
    });
  }
  replaceTodoMeta(target.task, oldToken, newToken);
  lines[line] = serializeTodoTask(target.task);
  const reconciled = reconcileTodoLines(lines);
  state.todoFocusLine = line;
  if (reconciled.join('\n') === editor.getValue()) {
    refreshTodoList();
    return;
  }
  writeTodoDocumentLines(reconciled, line);
}

function beginTodoTagEdit(label, line, token) {
  cancelTodoTextCommit();
  const chip = label.closest('.todo-chip') || label;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-tag-editor';
  input.value = token;
  input.setAttribute('aria-label', 'Edit tag');
  input.autocomplete = 'off';
  const suggestionsBox = document.createElement('div');
  suggestionsBox.className = 'todo-suggest todo-tag-suggest';
  suggestionsBox.setAttribute('role', 'listbox');
  suggestionsBox.setAttribute('aria-label', 'Existing tags');
  suggestionsBox.hidden = true;
  const wrap = document.createElement('span');
  wrap.className = 'todo-tag-editor-wrap';
  wrap.append(input, suggestionsBox);
  chip.replaceChildren(wrap);
  input.focus();
  input.select();

  let finished = false;
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    if (!commit) {
      refreshTodoList();
      return;
    }
    const next = normalizeTodoTagInput(input.value);
    state.todoFocusLine = line;
    applyTodoMetaEdit(line, token, next);
  };

  const suggestions = setupTodoTagSuggestions(
    input,
    suggestionsBox,
    (value) => {
      input.value = value;
      finish(true);
    },
    todoTagTypeFor(token)
  );
  input.addEventListener('keydown', (event) => {
    if (suggestions.handleKeyDown(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  suggestions.update(true);
  setupTodoTagDatePicker(input, finish);
}

function beginTodoAddTag(button, line) {
  cancelTodoTextCommit();
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'todo-tag-editor';
  input.placeholder = '+project  @context  key:value';
  input.setAttribute('aria-label', 'New tag');
  input.autocomplete = 'off';
  const suggestionsBox = document.createElement('div');
  suggestionsBox.className = 'todo-suggest todo-tag-suggest';
  suggestionsBox.setAttribute('role', 'listbox');
  suggestionsBox.setAttribute('aria-label', 'Existing tags');
  suggestionsBox.hidden = true;
  const wrap = document.createElement('span');
  wrap.className = 'todo-tag-editor-wrap';
  wrap.append(input, suggestionsBox);
  button.replaceWith(wrap);
  input.focus();

  let finished = false;
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    if (!commit) {
      refreshTodoList();
      return;
    }
    const token = normalizeTodoTagInput(input.value);
    if (token) {
      state.todoFocusLine = line;
      applyTodoMetaEdit(line, '', token);
    } else {
      refreshTodoList();
    }
  };

  const suggestions = setupTodoTagSuggestions(input, suggestionsBox, (value) => {
    input.value = value;
    finish(true);
  });
  input.addEventListener('keydown', (event) => {
    if (suggestions.handleKeyDown(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  suggestions.update(true);
  setupTodoTagDatePicker(input, finish);
}

let todoDatePicker = null;

function todoIsoToDate(value) {
  if (!TODO_ISO_DATE_RE.test(value || '')) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day, 12);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

function todoDateToIso(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function applyTodoDate(line, field, value, token) {
  let droppedCreation = false;
  updateTodoLine(line, (task) => {
    if (field === 'creationDate' || field === 'completionDate') {
      if (field === 'completionDate' && !value && task.creationDate) {
        // A completed line with a single date is ambiguous in todo.txt, so
        // removing the completion date also drops the creation date.
        task.creationDate = null;
        droppedCreation = true;
      }
      task[field] = value || null;
      return;
    }
    const colon = (token || '').indexOf(':');
    if (colon <= 0) return;
    replaceTodoMeta(
      task,
      token,
      value ? token.slice(0, colon + 1) + value : ''
    );
  });
  if (droppedCreation) {
    showToast(
      'Created date was removed so the completed line stays unambiguous.',
      '',
      2600
    );
  }
  state.todoFocusLine = line;
  refreshTodoList();
}

function closeTodoDatePicker(restoreFocus) {
  if (!todoDatePicker) return;
  const picker = todoDatePicker;
  todoDatePicker = null;
  if (picker.cleanup) picker.cleanup();
  picker.element.remove();
  if (picker.highlight && picker.highlight.isConnected) {
    picker.highlight.classList.remove('is-picking');
  }
  if (picker.anchor && picker.anchor.isConnected && restoreFocus) {
    picker.anchor.focus({ preventScroll: true });
  }
  if (picker.onClose) picker.onClose();
}

function todoTypedDateToken(input, caret) {
  const before = input.value.slice(0, caret);
  const match = before.match(/(^|\s)([A-Za-z][\w-]*:)$/);
  if (!match) return null;
  const key = match[2].slice(0, -1).toLowerCase();
  if (!TODO_DATE_KEYS.has(key)) return null;
  return { start: before.length - match[2].length, end: caret };
}

// Typing a date key such as `due:` in a task field opens the calendar so the
// date can be picked instead of typed by hand.
function maybeOpenTodoTypedDatePicker(input) {
  if (!input || document.activeElement !== input) return;
  const caret = input.selectionStart;
  if (caret == null || input.selectionEnd !== caret) return;
  const token = todoTypedDateToken(input, caret);
  if (todoDatePicker && todoDatePicker.anchor === input) {
    if (!token) closeTodoDatePicker(false);
    return;
  }
  if (!token) return;

  const insertAt = caret;
  openTodoDatePicker(input, {
    current: '',
    onChoose: (value) => {
      if (!value) return;
      const text = input.value;
      const start = Math.min(insertAt, text.length);
      input.value = text.slice(0, start) + value + text.slice(start);
      const position = start + value.length;
      try {
        input.setSelectionRange(position, position);
      } catch (e) {}
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const row = input.closest('.todo-item');
      if (row) {
        const line = Number(row.getAttribute('data-todo-line'));
        if (Number.isInteger(line)) {
          state.todoFocusLine = line;
          refreshTodoList();
          return;
        }
      }
      if (input.isConnected) input.focus({ preventScroll: true });
    },
  });
}

// The tag editor only holds one token, so a picked date must finish the edit
// immediately instead of re-rendering the row while the calendar still has
// focus. Closing the calendar without a choice drops an incomplete `due:`.
function setupTodoTagDatePicker(input, finish) {
  let pickingDate = false;
  let chosen = false;

  input.addEventListener('input', () => {
    if (document.activeElement !== input) return;
    const caret = input.selectionStart;
    if (caret == null || input.selectionEnd !== caret) return;
    const token = todoTypedDateToken(input, caret);
    if (todoDatePicker && todoDatePicker.anchor === input) {
      if (!token) closeTodoDatePicker(false);
      return;
    }
    if (!token) return;

    pickingDate = true;
    chosen = false;
    openTodoDatePicker(input, {
      current: '',
      onChoose: (value) => {
        chosen = true;
        pickingDate = false;
        if (!value) {
          finish(false);
          return;
        }
        const text = input.value;
        const start = Math.min(caret, text.length);
        input.value = text.slice(0, start) + value + text.slice(start);
        finish(true);
      },
      onClose: () => {
        setTimeout(() => {
          if (chosen || !pickingDate || !input.isConnected) return;
          pickingDate = false;
          if (todoDatePicker && todoDatePicker.anchor === input) return;
          finish(true);
        }, 0);
      },
    });
  });

  input.addEventListener('blur', () => {
    if (pickingDate) return;
    finish(true);
  });
}

function openTodoDatePicker(anchor, options) {
  const opts = options || {};
  const line = opts.line;
  const field = opts.field || null;
  const current = opts.current || '';
  const tagToken = opts.token || null;
  const onChoose = opts.onChoose || null;
  const onClose = opts.onClose || null;
  if (
    todoDatePicker &&
    todoDatePicker.anchor === anchor &&
    todoDatePicker.field === field &&
    todoDatePicker.token === tagToken
  ) {
    closeTodoDatePicker(true);
    return;
  }
  cancelTodoTextCommit();
  closeTodoDatePicker(false);

  const selected = TODO_ISO_DATE_RE.test(current || '') ? current : null;
  const initial = todoIsoToDate(selected || todoToday()) || new Date();
  const todayIso = todoToday();
  const view = {
    year: initial.getFullYear(),
    month: initial.getMonth(),
    selected,
  };

  const element = document.createElement('div');
  element.className = 'todo-date-pop';
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', 'Choose a date');

  const head = document.createElement('div');
  head.className = 'todo-date-pop-head';
  const previous = document.createElement('button');
  previous.type = 'button';
  previous.className = 'todo-date-nav';
  previous.setAttribute('data-nav', '-1');
  previous.setAttribute('aria-label', 'Previous month');
  previous.textContent = '\u2039';
  const monthLabel = document.createElement('span');
  monthLabel.className = 'todo-date-month';
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'todo-date-nav';
  next.setAttribute('data-nav', '1');
  next.setAttribute('aria-label', 'Next month');
  next.textContent = '\u203a';
  head.append(previous, monthLabel, next);

  const weekdays = document.createElement('div');
  weekdays.className = 'todo-date-weekdays';
  weekdays.setAttribute('aria-hidden', 'true');
  ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].forEach((name) => {
    const label = document.createElement('span');
    label.textContent = name;
    weekdays.appendChild(label);
  });

  const grid = document.createElement('div');
  grid.className = 'todo-date-grid';
  grid.setAttribute('role', 'grid');

  const foot = document.createElement('div');
  foot.className = 'todo-date-pop-foot';
  const todayButton = document.createElement('button');
  todayButton.type = 'button';
  todayButton.className = 'todo-date-today';
  todayButton.textContent = 'Today';
  todayButton.setAttribute('data-date-preset', 'today');
  const clearButton = document.createElement('button');
  clearButton.type = 'button';
  clearButton.className = 'todo-date-clear';
  clearButton.textContent = tagToken ? 'Remove' : 'Clear';
  clearButton.title = tagToken ? 'Remove this date tag' : 'Remove date';
  clearButton.setAttribute('data-date-preset', 'clear');
  clearButton.disabled = !selected;
  foot.append(todayButton, clearButton);

  element.append(head, weekdays, grid, foot);

  const render = () => {
    monthLabel.textContent = new Date(
      view.year,
      view.month,
      1,
      12
    ).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const first = new Date(view.year, view.month, 1, 12);
    const startOffset = (first.getDay() + 6) % 7; // Monday-first weeks
    const start = new Date(view.year, view.month, 1 - startOffset, 12);
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < 42; index++) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index, 12);
      const iso = todoDateToIso(date);
      const day = document.createElement('button');
      day.type = 'button';
      day.className = 'todo-date-day';
      day.setAttribute('data-date', iso);
      day.setAttribute('role', 'gridcell');
      day.textContent = String(date.getDate());
      day.setAttribute(
        'aria-label',
        date.toLocaleDateString(undefined, {
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }) + (iso === todayIso ? ' (today)' : '')
      );
      if (date.getMonth() !== view.month) day.classList.add('is-outside');
      if (iso === todayIso) day.classList.add('is-today');
      if (iso === view.selected) {
        day.classList.add('is-selected');
        day.setAttribute('aria-selected', 'true');
      }
      fragment.appendChild(day);
    }
    grid.replaceChildren(fragment);
  };

  const choose = (value) => {
    closeTodoDatePicker(false);
    if (onChoose) onChoose(value);
    else applyTodoDate(line, field, value, tagToken);
  };

  const onClick = (event) => {
    const nav = event.target.closest('[data-nav]');
    if (nav) {
      event.preventDefault();
      view.month += Number(nav.getAttribute('data-nav'));
      const normalized = new Date(view.year, view.month, 1, 12);
      view.year = normalized.getFullYear();
      view.month = normalized.getMonth();
      render();
      return;
    }
    const preset = event.target.closest('[data-date-preset]');
    if (preset) {
      event.preventDefault();
      if (preset.getAttribute('data-date-preset') === 'today') choose(todayIso);
      else choose('');
      return;
    }
    const day = event.target.closest('.todo-date-day');
    if (day) {
      event.preventDefault();
      choose(day.getAttribute('data-date'));
    }
  };

  const onKeyDown = (event) => {
    const day = event.target.closest('.todo-date-day');
    if (!day) return;
    let delta = 0;
    if (event.key === 'ArrowLeft') delta = -1;
    else if (event.key === 'ArrowRight') delta = 1;
    else if (event.key === 'ArrowUp') delta = -7;
    else if (event.key === 'ArrowDown') delta = 7;
    else if (event.key === 'Home' || event.key === 'End') {
      const offsetDate = todoIsoToDate(day.getAttribute('data-date'));
      if (!offsetDate) return;
      const offset = (offsetDate.getDay() + 6) % 7;
      delta = event.key === 'Home' ? -offset : 6 - offset;
    } else return;
    event.preventDefault();
    const from = todoIsoToDate(day.getAttribute('data-date'));
    if (!from) return;
    const targetDate = new Date(from.getFullYear(), from.getMonth(), from.getDate() + delta, 12);
    if (targetDate.getMonth() !== view.month || targetDate.getFullYear() !== view.year) {
      view.year = targetDate.getFullYear();
      view.month = targetDate.getMonth();
      render();
    }
    const target = grid.querySelector(
      '.todo-date-day[data-date="' + todoDateToIso(targetDate) + '"]'
    );
    if (target) target.focus({ preventScroll: true });
  };

  const onOutside = (event) => {
    if (element.contains(event.target) || anchor.contains(event.target)) return;
    closeTodoDatePicker(false);
  };
  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeTodoDatePicker(true);
  };
  const onScroll = (event) => {
    if (element.contains(event.target)) return;
    closeTodoDatePicker(false);
  };
  const onResize = () => closeTodoDatePicker(false);

  const cleanup = () => {
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
  };

  element.addEventListener('click', onClick);
  grid.addEventListener('keydown', onKeyDown);
  const highlight = anchor.closest('.todo-chip') || anchor;
  highlight.classList.add('is-picking');
  document.body.appendChild(element);

  const position = () => {
    const margin = 8;
    const inset =
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--mdv-top-inset')
      ) || 0;
    const minTop = margin + inset;
    const rect = anchor.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    let top = rect.bottom + 6;
    if (top + box.height > window.innerHeight - margin) {
      top = rect.top - box.height - 6;
    }
    top = Math.max(minTop, Math.min(top, window.innerHeight - box.height - margin));
    const left = Math.min(
      Math.max(margin, rect.left),
      Math.max(margin, window.innerWidth - box.width - margin)
    );
    element.style.top = Math.round(top) + 'px';
    element.style.left = Math.round(left) + 'px';
  };

  render();
  document.body.appendChild(element);
  position();
  const initialFocus =
    grid.querySelector('.is-selected') ||
    grid.querySelector('.is-today') ||
    grid.querySelector('.todo-date-day');
  if (initialFocus) initialFocus.focus({ preventScroll: true });
  todoDatePicker = { element, anchor, highlight, field, token: tagToken, cleanup, onClose };
  setTimeout(() => {
    if (!todoDatePicker || todoDatePicker.element !== element) return;
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
  }, 0);
}

function handleTodoMouseDown(event) {
  if (state.kind !== 'todo') return;
  if (!event.target.closest('.todo-view')) return;
  // A pointer press is about to move focus. Normalize what is already in the
  // editor, but keep the pending blur from rebuilding the list under the
  // control the user is about to use.
  cancelTodoTextCommit();
  if (editor) state.todoEntries = parseTodoSource(editor.getValue());
}

function handleTodoPreviewClick(event) {
  const actionElement = event.target.closest('[data-todo-action]');
  if (!actionElement || !actionElement.closest('.todo-view')) return false;
  const row = actionElement.closest('.todo-item');
  if (!row) return false;
  const line = Number(row.getAttribute('data-todo-line'));
  if (!Number.isInteger(line)) return false;
  const action = actionElement.getAttribute('data-todo-action');
  cancelTodoTextCommit();

  if (action === 'toggle') {
    toggleTodoComplete(line);
  } else if (action === 'toggle-subtasks') {
    if (!state.todoCollapsed) state.todoCollapsed = new Set();
    const id = actionElement.getAttribute('data-todo-id') || '';
    if (!id) return false;
    if (state.todoCollapsed.has(id)) state.todoCollapsed.delete(id);
    else state.todoCollapsed.add(id);
    renderTodoList();
  } else if (action === 'add-subtask') {
    const depth = Number(row.getAttribute('data-todo-depth')) || 0;
    openTodoSubtaskForm(row, line, depth);
  } else if (action === 'delete') {
    if (actionElement.getAttribute('data-confirm') !== '1') {
      actionElement.setAttribute('data-confirm', '1');
      actionElement.classList.add('confirm');
      actionElement.title = 'Click again to delete';
      window.setTimeout(() => {
        if (!actionElement.isConnected) return;
        actionElement.removeAttribute('data-confirm');
        actionElement.classList.remove('confirm');
        actionElement.title = 'Delete task';
      }, 2500);
      event.preventDefault();
      return true;
    }
    deleteTodoLine(line);
  } else if (action === 'edit-date' || action === 'add-date') {
    const field = actionElement.getAttribute('data-todo-field');
    if (field !== 'creationDate' && field !== 'completionDate') return false;
    const found = todoLineTask(line);
    if (!found) return false;
    const current = found.task[field] || '';
    openTodoDatePicker(actionElement, { line, field, current });
  } else if (action === 'edit-tag') {
    beginTodoTagEdit(
      actionElement,
      line,
      actionElement.getAttribute('data-todo-token') || ''
    );
  } else if (action === 'pick-date') {
    const token = actionElement.getAttribute('data-todo-token') || '';
    const colon = token.indexOf(':');
    const value = colon > 0 ? token.slice(colon + 1) : '';
    if (!TODO_ISO_DATE_RE.test(value)) return false;
    if (event.shiftKey || event.altKey) {
      beginTodoTagEdit(actionElement, line, token);
    } else {
      openTodoDatePicker(actionElement, { line, field: 'meta', current: value, token });
    }
  } else if (action === 'remove-tag') {
    const token = actionElement.getAttribute('data-todo-token') || '';
    state.todoFocusLine = line;
    applyTodoMetaEdit(line, token, '');
  } else if (action === 'add-tag') {
    beginTodoAddTag(actionElement, line);
  } else {
    return false;
  }

  event.preventDefault();
  return true;
}

function handleTodoPreviewChange(event) {
  const select = event.target.closest('.todo-priority');
  if (select && select.closest('.todo-view')) {
    const row = select.closest('.todo-item');
    const line = Number(row && row.getAttribute('data-todo-line'));
    if (!Number.isInteger(line)) return;
    if (!/^[A-Z]?$/.test(select.value)) return;
    cancelTodoTextCommit();
    updateTodoLine(line, (task) => {
      task.priority = select.value || null;
    });
    state.todoFocusLine = line;
    refreshTodoList();
    return;
  }
}

/* ------------------------------------------------------------------ *
 * Preview rendering
 * ------------------------------------------------------------------ */
const SANITIZE_CONFIG = {
  ADD_TAGS: ['input'],
  ADD_ATTR: ['target', 'rel', 'align', 'checked', 'disabled', 'type', 'data-math-index', 'style'],
  FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'script'],
  ALLOW_DATA_ATTR: true,
};

// Inline styles in Markdown are limited to presentation properties that make
// sense in prose. Values are still checked by the browser's CSS parser.
const PREVIEW_STYLE_KEYS = [
  'color',
  'background',
  'background-color',
  'font-weight',
  'font-style',
  'font-size',
  'font-family',
  'text-align',
  'text-decoration',
  'text-decoration-color',
  'text-decoration-line',
  'text-decoration-style',
  'text-decoration-thickness',
  'vertical-align',
  'line-height',
  'letter-spacing',
];
const PREVIEW_STYLE_PROPERTIES = new Set(PREVIEW_STYLE_KEYS);
const PREVIEW_STYLE_UNSAFE =
  /(?:url|expression|javascript|@import|var|env|attr|image-set|cross-fade|element)\s*[\(:]|\\\\/i;
let previewStyleScratch = null;
let allowPreviewStyles = false;
let purifyHooksInstalled = false;

function sanitizeMarkdownStyle(value) {
  const raw = String(value || '');
  if (!raw.trim() || PREVIEW_STYLE_UNSAFE.test(raw)) return '';
  const scratch =
    previewStyleScratch || (previewStyleScratch = document.createElement('span'));
  scratch.style.cssText = raw;
  const kept = [];
  for (let i = 0; i < scratch.style.length; i++) {
    const prop = scratch.style.item(i).toLowerCase();
    if (!PREVIEW_STYLE_PROPERTIES.has(prop)) continue;
    const val = scratch.style.getPropertyValue(prop).trim();
    if (!val || PREVIEW_STYLE_UNSAFE.test(val)) continue;
    if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports(prop, val)) continue;
    kept.push(`${prop}: ${val}`);
  }
  scratch.style.cssText = '';
  return kept.join('; ');
}

function installPurifyHooks() {
  if (purifyHooksInstalled || !window.DOMPurify) return;
  purifyHooksInstalled = true;
  window.DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (!allowPreviewStyles || data.attrName !== 'style') return;
    const clean = sanitizeMarkdownStyle(data.attrValue);
    if (clean) data.attrValue = clean;
    else data.keepAttr = false;
  });
}

/* ------------------------------------------------------------------ *
 * Markdown HTML / style syntax hints and validation
 * ------------------------------------------------------------------ */
const HTML_TAG_SUGGESTIONS = [
  'span', 'u', 'mark', 'kbd', 'sub', 'sup', 'details', 'summary', 'img',
  'div', 'p', 'br', 'a', 'strong', 'em', 'code', 'pre', 'blockquote',
  'del', 'ins', 'small', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol',
  'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'center',
  'figure', 'figcaption', 'hr', 'section', 'article', 'header', 'footer',
  'aside', 'main', 'nav', 'dl', 'dt', 'dd', 'label', 'button', 'input',
  'textarea', 'select', 'option', 'time', 'abbr', 'cite', 'q', 's', 'samp',
  'var', 'b', 'i', 'bdi', 'bdo', 'canvas', 'caption', 'col', 'colgroup',
  'data', 'datalist', 'dialog', 'fieldset', 'form', 'iframe', 'legend',
  'map', 'menu', 'meter', 'object', 'optgroup', 'output', 'picture',
  'progress', 'ruby', 'rt', 'rp', 'source', 'style', 'template', 'track',
  'video', 'audio', 'wbr', 'script', 'embed', 'base', 'link', 'meta',
  'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'text',
  'g', 'defs', 'use', 'symbol', 'marker', 'clipPath', 'linearGradient',
  'radialGradient', 'stop',
];
const HTML_TAG_SET = new Set(HTML_TAG_SUGGESTIONS.map((tag) => tag.toLowerCase()));
const HTML_FORBIDDEN_TAGS = new Set([
  'style', 'form', 'iframe', 'object', 'embed', 'base', 'meta', 'link',
  'script',
]);
const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);
const HTML_OPTIONAL_CLOSE_TAGS = new Set([
  'p', 'li', 'dt', 'dd', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot',
  'option', 'colgroup',
]);
const HTML_SKIP_ATTR_TAGS = new Set([
  'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'text',
  'g', 'defs', 'use', 'symbol', 'marker', 'clippath', 'lineargradient',
  'radialgradient', 'stop', 'math',
]);

const HTML_GLOBAL_ATTRIBUTES = [
  'style', 'class', 'title', 'id', 'align', 'dir', 'lang', 'hidden',
  'role', 'tabindex',
];
const HTML_TAG_ATTRIBUTES = {
  a: ['href', 'target', 'rel', 'download', 'hreflang', 'type', 'name'],
  area: ['alt', 'coords', 'href', 'shape', 'target', 'rel'],
  audio: ['src', 'controls', 'loop', 'muted', 'autoplay', 'preload'],
  blockquote: ['cite'],
  button: ['type', 'name', 'value', 'disabled', 'form'],
  col: ['span', 'width'],
  colgroup: ['span'],
  data: ['value'],
  del: ['cite', 'datetime'],
  details: ['open'],
  dialog: ['open'],
  fieldset: ['disabled', 'form', 'name'],
  form: ['action', 'method', 'target', 'name'],
  img: ['src', 'alt', 'width', 'height', 'loading', 'decoding', 'srcset', 'sizes', 'usemap', 'border'],
  input: ['type', 'name', 'value', 'placeholder', 'checked', 'disabled', 'readonly', 'required', 'min', 'max', 'step', 'pattern', 'size', 'maxlength', 'minlength', 'accept', 'multiple', 'autocomplete', 'autofocus', 'form'],
  ins: ['cite', 'datetime'],
  label: ['for'],
  li: ['value'],
  map: ['name'],
  meter: ['value', 'min', 'max', 'low', 'high', 'optimum'],
  ol: ['start', 'reversed', 'type'],
  optgroup: ['label', 'disabled'],
  option: ['value', 'selected', 'disabled', 'label'],
  output: ['for', 'form', 'name'],
  progress: ['value', 'max'],
  q: ['cite'],
  select: ['name', 'disabled', 'multiple', 'size', 'required', 'autocomplete', 'autofocus', 'form'],
  source: ['src', 'type', 'media', 'srcset', 'sizes'],
  table: ['border', 'cellpadding', 'cellspacing', 'width', 'summary'],
  td: ['colspan', 'rowspan', 'headers', 'scope', 'abbr', 'valign', 'width', 'height', 'nowrap'],
  textarea: ['name', 'rows', 'cols', 'placeholder', 'disabled', 'readonly', 'required', 'maxlength', 'minlength', 'wrap', 'autocomplete', 'autofocus', 'form'],
  th: ['colspan', 'rowspan', 'headers', 'scope', 'abbr', 'valign', 'width', 'height', 'nowrap'],
  time: ['datetime'],
  track: ['src', 'kind', 'srclang', 'label', 'default'],
  video: ['src', 'controls', 'poster', 'width', 'height', 'loop', 'muted', 'autoplay', 'preload'],
};
const HTML_BOOLEAN_ATTRS = new Set(['hidden', 'open', 'checked', 'disabled', 'readonly', 'required', 'multiple', 'selected', 'reversed', 'controls', 'loop', 'muted', 'autoplay', 'default', 'nowrap']);
const HTML_ATTR_VALUES = {
  align: ['left', 'center', 'right', 'justify', 'top', 'middle', 'bottom'],
  dir: ['ltr', 'rtl', 'auto'],
  target: ['_blank', '_self', '_parent', '_top'],
  loading: ['lazy', 'eager'],
  decoding: ['sync', 'async', 'auto'],
  type: ['text', 'checkbox', 'radio', 'submit', 'button', 'hidden', 'number', 'email', 'search', 'password', 'range'],
  scope: ['row', 'col', 'rowgroup', 'colgroup'],
  autocomplete: ['on', 'off'],
  method: ['get', 'post'],
};

const CSS_COLOR_VALUES = [
  'red', 'blue', 'green', 'teal', 'navy', 'orange', 'purple', 'gray',
  'black', 'white', 'transparent', 'currentColor', 'rgb(0, 0, 0)',
  'rgba(0, 0, 0, 0.5)', 'hsl(0, 0%, 0%)', '#c0392b', '#000000', '#ffffff',
  'silver', 'maroon', 'fuchsia', 'lime', 'olive', 'yellow', 'aqua',
  'aliceblue', 'antiquewhite', 'aquamarine', 'azure', 'beige', 'bisque',
  'blanchedalmond', 'blueviolet', 'brown', 'burlywood', 'cadetblue',
  'chartreuse', 'chocolate', 'coral', 'cornflowerblue', 'cornsilk',
  'crimson', 'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray',
  'darkgreen', 'darkkhaki', 'darkmagenta', 'darkolivegreen', 'darkorange',
  'darkorchid', 'darkred', 'darksalmon', 'darkseagreen', 'darkslateblue',
  'darkslategray', 'darkturquoise', 'darkviolet', 'deeppink', 'deepskyblue',
  'dimgray', 'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen',
  'gainsboro', 'ghostwhite', 'gold', 'goldenrod', 'greenyellow', 'honeydew',
  'hotpink', 'indianred', 'indigo', 'ivory', 'khaki', 'lavender',
  'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue', 'lightcoral',
  'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightpink',
  'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray',
  'lightsteelblue', 'lightyellow', 'limegreen', 'linen', 'magenta',
  'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple',
  'mediumseagreen', 'mediumslateblue', 'mediumspringgreen',
  'mediumturquoise', 'mediumvioletred', 'midnightblue', 'mintcream',
  'mistyrose', 'moccasin', 'navajowhite', 'oldlace', 'olivedrab',
  'orangered', 'orchid', 'palegoldenrod', 'palegreen', 'paleturquoise',
  'palevioletred', 'papayawhip', 'peachpuff', 'peru', 'pink', 'plum',
  'powderblue', 'rebeccapurple', 'rosybrown', 'royalblue', 'saddlebrown',
  'salmon', 'sandybrown', 'seagreen', 'seashell', 'sienna', 'skyblue',
  'slateblue', 'slategray', 'snow', 'springgreen', 'steelblue', 'tan',
  'thistle', 'tomato', 'turquoise', 'violet', 'wheat', 'whitesmoke',
  'yellowgreen',
];
const CSS_VALUE_SUGGESTIONS = {
  color: CSS_COLOR_VALUES,
  'background-color': CSS_COLOR_VALUES,
  background: ['none', ...CSS_COLOR_VALUES],
  'font-weight': ['normal', 'bold', 'bolder', 'lighter', '100', '200', '300', '400', '500', '600', '700', '800', '900'],
  'font-style': ['normal', 'italic', 'oblique'],
  'font-size': ['medium', 'small', 'large', 'x-small', 'smaller', 'larger', '12px', '14px', '16px', '18px', '20px', '24px', '0.8em', '0.9em', '1em', '1.2em', '1.5em', '2em'],
  'font-family': ['sans-serif', 'serif', 'monospace', 'system-ui', 'cursive', 'fantasy', '"Ubuntu Sans"', '"Noto Sans"', '"DejaVu Sans"'],
  'text-align': ['left', 'center', 'right', 'justify', 'start', 'end'],
  'text-decoration': ['none', 'underline', 'overline', 'line-through', 'underline line-through'],
  'text-decoration-line': ['none', 'underline', 'overline', 'line-through'],
  'text-decoration-style': ['solid', 'double', 'dotted', 'dashed', 'wavy'],
  'text-decoration-color': CSS_COLOR_VALUES,
  'text-decoration-thickness': ['auto', 'from-font', '1px', '2px', '3px'],
  'vertical-align': ['baseline', 'sub', 'super', 'top', 'middle', 'bottom', 'text-top', 'text-bottom'],
  'line-height': ['normal', '1', '1.2', '1.4', '1.5', '1.6', '1.8', '2', '120%', '150%'],
  'letter-spacing': ['normal', '0', '0.02em', '0.05em', '0.1em', '1px', '2px'],
};

function levenshteinDistance(a, b) {
  const left = String(a).toLowerCase();
  const right = String(b).toLowerCase();
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const row = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return prev[right.length];
}

function bestSuggestion(value, candidates) {
  const input = String(value || '').toLowerCase();
  if (!input) return '';
  let best = '';
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const distance = levenshteinDistance(input, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  const limit = input.length <= 3 ? 1 : Math.max(2, Math.floor(input.length / 3));
  return best && bestDistance <= limit ? best : '';
}

function maskMarkdownCodeAndComments(source) {
  const lines = source.split('\n');
  let fence = null;
  const out = [];
  for (const line of lines) {
    if (fence) {
      out.push(' '.repeat(line.length));
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) {
      fence = { ch: open[1][0], len: open[1].length };
      out.push(' '.repeat(line.length));
      continue;
    }
    const chars = line.split('');
    let i = 0;
    while (i < line.length) {
      if (line[i] === '`') {
        let len = 1;
        while (line[i + len] === '`') len++;
        const end = line.indexOf('`'.repeat(len), i + len);
        if (end !== -1) {
          for (let k = i; k < end + len; k++) chars[k] = ' ';
          i = end + len;
          continue;
        }
      }
      i++;
    }
    out.push(chars.join(''));
  }
  return out
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ' '));
}

// Math delimiters are Markdown syntax, not HTML. Comparisons such as $m<n$
// or $0\le f(n)<c\,g(n)$ must not be paired with a later ">" into a fake tag.
// Blank the math regions while preserving their length so line/column offsets
// stay valid for the editor diagnostics.
function maskMarkdownMath(text) {
  const chars = text.split('');
  const blank = (from, to) => {
    for (let k = from; k < to; k++) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '\\') {
      const next = text[i + 1];
      if (next === '[') {
        const close = findUnescaped(text, '\\]', i + 2);
        if (close !== -1) {
          blank(i, close + 2);
          i = close + 2;
          continue;
        }
      } else if (next === '(') {
        const close = findUnescaped(text, '\\)', i + 2);
        if (close !== -1) {
          blank(i, close + 2);
          i = close + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (c === '$') {
      if (text[i + 1] === '$') {
        const close = findUnescaped(text, '$$', i + 2);
        if (close !== -1) {
          blank(i, close + 2);
          i = close + 2;
          continue;
        }
        i += 2;
        continue;
      }
      const next = text[i + 1];
      if (next && !/\s/.test(next) && next !== '$') {
        const close = findInlineDollarClose(text, i + 1);
        if (close !== -1 && text.slice(i + 1, close).trim()) {
          blank(i, close + 1);
          i = close + 1;
          continue;
        }
      }
    }
    i++;
  }
  return chars.join('');
}

function sourceLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLinePos(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, ch: Math.max(0, offset - starts[lo]) };
}

function htmlAttributeCandidates(tag) {
  const list = [...HTML_GLOBAL_ATTRIBUTES, ...(HTML_TAG_ATTRIBUTES[tag] || [])];
  return Array.from(new Set(list));
}

function splitStyleDeclarations(value) {
  const out = [];
  let start = 0;
  let quote = null;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === quote && value[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ';' && depth === 0) {
      out.push({ text: value.slice(start, i), start });
      start = i + 1;
    }
  }
  out.push({ text: value.slice(start), start });
  return out;
}

function validateMarkdownStyle(value, valueStartAbs, starts, push) {
  for (const declaration of splitStyleDeclarations(value)) {
    const raw = declaration.text;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lead = raw.length - raw.trimStart().length;
    const declStart = valueStartAbs + declaration.start + lead;
    const colon = trimmed.indexOf(':');
    if (colon === -1) {
      push(declStart, declStart + trimmed.length, 'Style declaration is missing ":".');
      continue;
    }
    const propPart = trimmed.slice(0, colon);
    const prop = propPart.trim().toLowerCase();
    const propLead = propPart.length - propPart.trimStart().length;
    const propStart = declStart + propLead;
    if (!prop) {
      push(declStart, declStart + colon + 1, 'Missing style property name before ":".');
      continue;
    }
    if (!PREVIEW_STYLE_PROPERTIES.has(prop)) {
      const suggestion = bestSuggestion(prop, PREVIEW_STYLE_KEYS);
      push(
        propStart,
        declStart + propPart.length,
        `Unknown style property "${prop}".` +
          (suggestion ? ` Did you mean "${suggestion}"?` : '')
      );
      continue;
    }
    const afterColon = trimmed.slice(colon + 1);
    const val = afterColon.trim();
    const valLead = afterColon.length - afterColon.trimStart().length;
    const valStart = declStart + colon + 1 + valLead;
    if (!val) {
      push(valStart, declStart + trimmed.length, `Missing value for style property "${prop}".`);
      continue;
    }
    const valid =
      !PREVIEW_STYLE_UNSAFE.test(val) &&
      (!(typeof CSS !== 'undefined' && CSS.supports) || CSS.supports(prop, val));
    if (!valid) {
      push(valStart, valStart + val.length, `Invalid value "${val}" for style property "${prop}".`);
    }
  }
}

function validateTagAttributes(tag, attrs, attrsStartAbs, starts, push) {
  if (HTML_SKIP_ATTR_TAGS.has(tag)) return;
  const candidates = htmlAttributeCandidates(tag);
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && /\s/.test(attrs[i])) i++;
    if (i >= attrs.length) break;
    if (attrs[i] === '/' && i === attrs.length - 1) break;
    const nameStart = i;
    while (i < attrs.length && !/[\s=/>]/.test(attrs[i])) i++;
    const name = attrs.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    const nameEnd = i;
    let j = i;
    while (j < attrs.length && /\s/.test(attrs[j])) j++;
    let value = null;
    let valueStart = attrsStartAbs + j;
    let valueEnd = valueStart;
    let unterminated = false;
    if (attrs[j] === '=') {
      j++;
      while (j < attrs.length && /\s/.test(attrs[j])) j++;
      if (attrs[j] === '"' || attrs[j] === "'") {
        const quote = attrs[j];
        j++;
        const safeStart = j;
        while (j < attrs.length && attrs[j] !== quote) j++;
        value = attrs.slice(safeStart, j);
        valueStart = attrsStartAbs + safeStart;
        valueEnd = attrsStartAbs + j;
        if (j < attrs.length && attrs[j] === quote) j++;
        else unterminated = true;
      } else {
        const safeStart = j;
        while (j < attrs.length && !/[\s>]/.test(attrs[j])) j++;
        value = attrs.slice(safeStart, j);
        valueStart = attrsStartAbs + safeStart;
        valueEnd = attrsStartAbs + j;
      }
      i = j;
    } else {
      i = j;
    }
    const lower = name.toLowerCase();
    const nameStartAbs = attrsStartAbs + nameStart;
    const nameEndAbs = attrsStartAbs + nameEnd;
    if (lower.startsWith('on')) {
      push(nameStartAbs, nameEndAbs, `Event handler attribute "${name}" is removed from the preview.`);
      continue;
    }
    const known = lower.startsWith('data-') || lower.startsWith('aria-') || candidates.includes(lower);
    if (!known) {
      const suggestion = bestSuggestion(lower, candidates);
      push(
        nameStartAbs,
        nameEndAbs,
        `Unknown attribute "${name}" on <${tag}>.` +
          (suggestion ? ` Did you mean "${suggestion}"?` : '')
      );
      continue;
    }
    if (unterminated) {
      push(nameStartAbs, nameEndAbs, `Unterminated value for attribute "${name}".`);
      continue;
    }
    if (value == null && lower === 'style') {
      push(nameStartAbs, nameEndAbs, 'Missing value for attribute "style".');
      continue;
    }
    if (value == null) continue;
    if (lower === 'style') {
      validateMarkdownStyle(value, valueStart, starts, push);
    } else if (HTML_ATTR_VALUES[lower]) {
      const val = value.trim().toLowerCase();
      const allowed = HTML_ATTR_VALUES[lower];
      if (val && !allowed.includes(val) && lower !== 'align') {
        const suggestion = bestSuggestion(val, allowed);
        push(
          valueStart,
          valueEnd,
          `Invalid value "${value}" for "${name}".` +
            (suggestion ? ` Did you mean "${suggestion}"?` : '')
        );
      }
    }
  }
}

function validateMarkdownSyntax(source) {
  if (!source || source.indexOf('<') === -1) return [];
  const masked = maskMarkdownMath(maskMarkdownCodeAndComments(source));
  const starts = sourceLineStarts(source);
  const diagnostics = [];
  const push = (start, end, message) => {
    const from = offsetToLinePos(starts, start);
    const to = offsetToLinePos(starts, Math.max(start + 1, end));
    diagnostics.push({ start, end, from, to, message });
  };
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let match;
  while ((match = tagRe.exec(masked))) {
    const raw = match[0];
    let slashes = 0;
    for (let k = match.index - 1; k >= 0 && source[k] === '\\'; k--) slashes++;
    if (slashes % 2 === 1) continue;
    if (/^<(?:https?|ftp|mailto|tel):/i.test(raw) || /^<[^\s<>@]+@[^\s<>]+>$/.test(raw)) continue;
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const nameStart = match.index + 1 + match[1].length;
    const nameEnd = nameStart + match[2].length;
    const attrsStart = nameEnd;
    const attrs = match[3] || '';
    if (HTML_FORBIDDEN_TAGS.has(tag)) {
      if (!closing) {
        push(match.index, match.index + raw.length, `HTML tag <${tag}> is not allowed in the preview.`);
      }
      continue;
    }
    if (!HTML_TAG_SET.has(tag)) {
      if (!closing) {
        const suggestion = bestSuggestion(tag, HTML_TAG_SUGGESTIONS);
        if (suggestion) {
          push(nameStart, nameEnd, `Unknown HTML tag <${tag}>. Did you mean <${suggestion}>?`);
        }
      }
      continue;
    }
    if (closing) {
      if (!stack.length) {
        push(match.index, match.index + raw.length, `Unexpected closing tag </${tag}>.`);
        continue;
      }
      const top = stack[stack.length - 1];
      if (top.tag === tag) {
        stack.pop();
        continue;
      }
      let idx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].tag === tag) {
          idx = k;
          break;
        }
      }
      if (idx === -1) {
        push(match.index, match.index + raw.length, `Unexpected closing tag </${tag}>.`);
        continue;
      }
      for (let k = stack.length - 1; k > idx; k--) {
        const item = stack[k];
        if (!HTML_OPTIONAL_CLOSE_TAGS.has(item.tag)) {
          push(item.nameStart, item.nameEnd, `Unclosed <${item.tag}> tag.`);
        }
      }
      stack.length = idx;
      continue;
    }
    const selfClosing = /(?:^|\s)\/\s*$/.test(attrs);
    const attrBody = selfClosing ? attrs.replace(/\/\s*$/, '') : attrs;
    validateTagAttributes(tag, attrBody, attrsStart, starts, push);
    if (!selfClosing && !HTML_VOID_TAGS.has(tag)) {
      stack.push({ tag, nameStart, nameEnd });
    }
  }
  for (const item of stack) {
    if (!HTML_OPTIONAL_CLOSE_TAGS.has(item.tag)) {
      push(item.nameStart, item.nameEnd, `Unclosed <${item.tag}> tag.`);
    }
  }
  diagnostics.sort((a, b) => a.start - b.start);
  const seen = new Set();
  return diagnostics
    .filter((item) => {
      const key = `${item.start}:${item.end}:${item.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 40);
}

function buildSyntaxIssuesPanel(diagnostics) {
  const panel = document.createElement('aside');
  panel.className = 'syntax-issues i18n-ui';
  panel.setAttribute('aria-label', 'HTML and CSS syntax check');
  const title = document.createElement('div');
  title.className = 'syntax-issues-title';
  title.textContent = `${diagnostics.length} HTML / style syntax issue${diagnostics.length === 1 ? '' : 's'}`;
  const list = document.createElement('ul');
  list.className = 'syntax-issues-list';
  diagnostics.slice(0, 14).forEach((diag) => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `Line ${diag.from.line + 1}, col ${diag.from.ch + 1}: ${diag.message}`;
    button.title = 'Jump to this place in the editor';
    button.addEventListener('click', () => {
      if (!editor || state.kind !== 'markdown') return;
      if (state.mode === 'preview') applyMode('split', { focus: true });
      editor.focus();
      editor.setCursor(diag.from);
    });
    li.appendChild(button);
    list.appendChild(li);
  });
  panel.append(title, list);
  if (diagnostics.length > 14) {
    const more = document.createElement('div');
    more.className = 'syntax-issues-more';
    more.textContent = `and ${diagnostics.length - 14} more issue${diagnostics.length - 14 === 1 ? '' : 's'}`;
    panel.appendChild(more);
  }
  return panel;
}

let markdownDiagnostics = [];
let diagnosticMarks = [];
let diagnosticTimer = null;
let diagnosticIdle = null;

function clearDiagnosticMarks() {
  for (const mark of diagnosticMarks) {
    try {
      mark.clear();
    } catch (e) {}
  }
  diagnosticMarks = [];
}

function applyDiagnosticMarks(diagnostics) {
  clearDiagnosticMarks();
  if (!editor || state.kind !== 'markdown') return;
  for (const diag of diagnostics.slice(0, 40)) {
    try {
      const mark = editor.markText(diag.from, diag.to, {
        className: 'mdv-syntax-error',
        title: diag.message,
      });
      diagnosticMarks.push(mark);
    } catch (e) {}
  }
}

function updatePreviewDiagnosticsPanel(diagnostics) {
  if (!dom.preview) return;
  const existing = dom.preview.querySelector(':scope > .syntax-issues');
  if (diagnostics && diagnostics.length) {
    const panel = buildSyntaxIssuesPanel(diagnostics);
    if (existing) existing.replaceWith(panel);
    else dom.preview.insertBefore(panel, dom.preview.firstChild);
  } else if (existing) {
    existing.remove();
  }
}

function updateMarkdownDiagnostics(source) {
  const text = source == null ? (editor ? editor.getValue() : '') : source;
  markdownDiagnostics = state.kind === 'markdown' ? validateMarkdownSyntax(text) : [];
  applyDiagnosticMarks(markdownDiagnostics);
  return markdownDiagnostics;
}

function cancelMarkdownDiagnostics() {
  clearTimeout(diagnosticTimer);
  diagnosticTimer = null;
  if (diagnosticIdle != null) {
    if (window.cancelIdleCallback) window.cancelIdleCallback(diagnosticIdle);
    else clearTimeout(diagnosticIdle);
    diagnosticIdle = null;
  }
}

function scheduleMarkdownDiagnostics(delay) {
  cancelMarkdownDiagnostics();
  diagnosticTimer = setTimeout(() => {
    diagnosticTimer = null;
    const run = () => {
      diagnosticIdle = null;
      if (!editor) return;
      if (state.kind !== 'markdown') {
        markdownDiagnostics = [];
        clearDiagnosticMarks();
        return;
      }
      updateMarkdownDiagnostics();
    };
    if (window.requestIdleCallback) {
      diagnosticIdle = window.requestIdleCallback(
        (deadline) => {
          if (!deadline.didTimeout && deadline.timeRemaining() < 2) {
            scheduleMarkdownDiagnostics(80);
            return;
          }
          run();
        },
        { timeout: 500 }
      );
    } else {
      run();
    }
  }, delay == null ? 450 : delay);
}

/* ------------------------------------------------------------------ *
 * Editor autocomplete for HTML tags and inline style
 * ------------------------------------------------------------------ */
let completionTimer = null;
const editorCompletion = {
  box: null,
  items: [],
  active: 0,
  context: null,
  applying: false,
};

function ensureEditorCompletionBox() {
  if (editorCompletion.box && editorCompletion.box.isConnected) return editorCompletion.box;
  const box = document.createElement('div');
  box.className = 'editor-suggest';
  box.setAttribute('role', 'listbox');
  box.setAttribute('aria-label', 'Editor suggestions');
  box.hidden = true;
  box.addEventListener('mousedown', (event) => event.preventDefault());
  box.addEventListener('click', (event) => {
    const item = event.target.closest('.editor-suggest-item');
    if (!item) return;
    event.preventDefault();
    acceptEditorCompletion(Number(item.dataset.index));
  });
  document.body.appendChild(box);
  editorCompletion.box = box;
  return box;
}

function hideEditorCompletion() {
  if (editorCompletion.box) editorCompletion.box.hidden = true;
  editorCompletion.items = [];
  editorCompletion.context = null;
  editorCompletion.active = 0;
}

function styleCompletionContext(line, cur, valuePart, valueStartCh) {
  let start = 0;
  for (let i = 0; i < valuePart.length; i++) {
    if (valuePart[i] === ';') start = i + 1;
  }
  const segment = valuePart.slice(start);
  const leading = segment.length - segment.trimStart().length;
  const trimmed = segment.trimStart();
  const colon = trimmed.indexOf(':');
  if (colon === -1) {
    if (/\s/.test(trimmed)) return null;
    return {
      kind: 'style-key',
      prefix: trimmed,
      from: { line: cur.line, ch: valueStartCh + start + leading },
      to: cur,
    };
  }
  const prop = trimmed.slice(0, colon).trim().toLowerCase();
  if (!prop) return null;
  const afterColon = trimmed.slice(colon + 1);
  const leadingVal = afterColon.length - afterColon.trimStart().length;
  const prefix = afterColon.trimStart();
  return {
    kind: 'style-value',
    prop,
    prefix,
    from: {
      line: cur.line,
      ch: valueStartCh + start + leading + colon + 1 + leadingVal,
    },
    to: cur,
  };
}

function htmlCompletionContext(cm) {
  const cur = cm.getCursor('head');
  const line = cm.getLine(cur.line);
  const before = line.slice(0, cur.ch);
  const lt = before.lastIndexOf('<');
  if (lt === -1) return null;
  if (before.lastIndexOf('>') > lt) return null;
  const raw = before.slice(lt + 1);
  if (!raw || raw.startsWith('!') || /^\s/.test(raw)) return null;
  if (/^(?:https?|ftp|mailto|tel):/i.test(raw)) return null;
  let closing = false;
  let body = raw;
  if (body.startsWith('/')) {
    closing = true;
    body = body.slice(1);
    if (!body || /^\s/.test(body)) return null;
  }
  const tagMatch = body.match(/^([A-Za-z][A-Za-z0-9-]*)?/);
  const tagPrefix = tagMatch ? tagMatch[1] || '' : '';
  const afterTag = body.slice(tagPrefix.length);
  if (closing) {
    if (afterTag.length > 0 || !/^([A-Za-z][A-Za-z0-9-]*)?$/.test(body)) return null;
    return {
      kind: 'tag',
      prefix: tagPrefix,
      from: { line: cur.line, ch: lt + 2 },
      to: cur,
    };
  }
  if (!tagPrefix && body.length > 0) return null;
  if (afterTag.length === 0) {
    return {
      kind: 'tag',
      prefix: tagPrefix,
      from: { line: cur.line, ch: lt + 1 },
      to: cur,
    };
  }
  if (!/^\s/.test(afterTag)) return null;
  if (!tagPrefix) return null;
  const tagName = tagPrefix.toLowerCase();
  const attrsStartCh = lt + 1 + tagPrefix.length;
  const attrText = afterTag;
  let quote = null;
  let quoteStart = -1;
  for (let i = 0; i < attrText.length; i++) {
    const ch = attrText[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        quoteStart = -1;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      quoteStart = i;
    }
  }
  if (quote) {
    const beforeQuote = attrText.slice(0, quoteStart);
    const match = beforeQuote.match(/([A-Za-z_:][\w:.-]*)\s*=\s*$/);
    if (!match) return null;
    const attrName = match[1].toLowerCase();
    const valueStartRel = quoteStart + 1;
    const valuePart = attrText.slice(valueStartRel);
    const valueStartCh = attrsStartCh + valueStartRel;
    if (attrName === 'style') {
      return styleCompletionContext(line, cur, valuePart, valueStartCh);
    }
    if (HTML_ATTR_VALUES[attrName]) {
      return {
        kind: 'attr-value',
        attr: attrName,
        prefix: valuePart,
        from: { line: cur.line, ch: valueStartCh },
        to: cur,
      };
    }
    return null;
  }
  const unquoted = attrText.match(/([A-Za-z_:][\w:.-]*)\s*=\s*([^\s"'=<>`]*)$/);
  if (unquoted) {
    const attrName = unquoted[1].toLowerCase();
    const prefix = unquoted[2];
    const valueStartCh = attrsStartCh + attrText.length - prefix.length;
    if (attrName === 'style') {
      return styleCompletionContext(line, cur, prefix, valueStartCh);
    }
    if (HTML_ATTR_VALUES[attrName]) {
      return {
        kind: 'attr-value',
        attr: attrName,
        prefix,
        from: { line: cur.line, ch: valueStartCh },
        to: cur,
      };
    }
    return null;
  }
  const tokenMatch = attrText.match(/([A-Za-z_:][\w:.-]*)$/);
  const prefix = tokenMatch ? tokenMatch[1] : '';
  if (!prefix && !/\s$/.test(attrText)) return null;
  const startRel = attrText.length - prefix.length;
  return {
    kind: 'attr',
    tag: tagName,
    prefix,
    from: { line: cur.line, ch: attrsStartCh + startRel },
    to: cur,
  };
}

function completionItemsForContext(context) {
  if (!context) return [];
  let candidates = [];
  if (context.kind === 'tag') {
    candidates = HTML_TAG_SUGGESTIONS.filter((name) => !HTML_FORBIDDEN_TAGS.has(name)).map((name) => ({
      label: name,
      insert: name,
      kind: 'tag',
    }));
  } else if (context.kind === 'attr') {
    candidates = htmlAttributeCandidates(context.tag).map((name) => {
      const bool = HTML_BOOLEAN_ATTRS.has(name);
      return {
        label: name,
        insert: bool ? name : `${name}=""`,
        cursorOffset: bool ? undefined : name.length + 2,
        kind: 'attr',
        reopen: !bool && (name === 'style' || !!HTML_ATTR_VALUES[name]),
      };
    });
  } else if (context.kind === 'attr-value') {
    candidates = (HTML_ATTR_VALUES[context.attr] || []).map((value) => ({
      label: value,
      insert: value,
      kind: 'value',
    }));
  } else if (context.kind === 'style-key') {
    candidates = PREVIEW_STYLE_KEYS.map((name) => ({
      label: name,
      insert: `${name}: `,
      kind: 'style',
      reopen: true,
    }));
  } else if (context.kind === 'style-value') {
    candidates = (CSS_VALUE_SUGGESTIONS[context.prop] || []).map((value) => ({
      label: value,
      insert: value,
      kind: 'value',
    }));
  }
  const prefix = String(context.prefix || '').toLowerCase();
  return candidates.filter((item) => item.label.toLowerCase().startsWith(prefix)).slice(0, 24);
}

function positionEditorCompletion() {
  const box = editorCompletion.box;
  if (!box || box.hidden || !editor) return;
  const coords = editor.cursorCoords(editorCompletion.context.to, 'window');
  let left = coords.left;
  let top = coords.bottom + 4;
  const width = box.offsetWidth;
  const height = box.offsetHeight;
  const maxLeft = window.innerWidth - width - 8;
  if (left > maxLeft) left = Math.max(8, maxLeft);
  if (left < 8) left = 8;
  if (top + height > window.innerHeight - 8) {
    top = Math.max(8, coords.top - height - 4);
  }
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
}

function showEditorCompletion(context, items) {
  const box = ensureEditorCompletionBox();
  box.replaceChildren();
  items.forEach((item, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'editor-suggest-item' + (index === 0 ? ' is-active' : '');
    button.dataset.index = String(index);
    button.setAttribute('role', 'option');
    const label = document.createElement('span');
    label.className = 'editor-suggest-label';
    label.textContent = item.label;
    const kind = document.createElement('span');
    kind.className = 'editor-suggest-kind';
    kind.textContent = item.kind || '';
    button.append(label, kind);
    box.appendChild(button);
  });
  editorCompletion.context = context;
  editorCompletion.items = items;
  editorCompletion.active = 0;
  box.hidden = false;
  positionEditorCompletion();
}

function moveEditorCompletion(delta) {
  if (!editorCompletion.box || editorCompletion.box.hidden || !editorCompletion.items.length) return;
  const count = editorCompletion.items.length;
  editorCompletion.active = (editorCompletion.active + delta + count) % count;
  editorCompletion.box.querySelectorAll('.editor-suggest-item').forEach((item, index) => {
    const active = index === editorCompletion.active;
    item.classList.toggle('is-active', active);
    if (active) item.scrollIntoView({ block: 'nearest' });
  });
}

function acceptEditorCompletion(index) {
  if (!editorCompletion.box || editorCompletion.box.hidden || !editorCompletion.items.length) return false;
  const item = editorCompletion.items[index == null ? editorCompletion.active : index];
  const context = editorCompletion.context;
  if (!item || !context) return false;
  const insert = item.insert == null ? item.label : item.insert;
  const cursorOffset = item.cursorOffset == null ? insert.length : item.cursorOffset;
  const reopen = item.reopen === true;
  editorCompletion.applying = true;
  editor.replaceRange(insert, context.from, context.to, 'complete');
  editor.setCursor({ line: context.from.line, ch: context.from.ch + cursorOffset });
  editor.focus();
  hideEditorCompletion();
  window.setTimeout(() => {
    editorCompletion.applying = false;
    if (reopen && state.kind === 'markdown') updateEditorCompletion(true);
  }, 0);
  return true;
}

function handleEditorCompletionKey(key) {
  if (!editorCompletion.box || editorCompletion.box.hidden || !editorCompletion.items.length) {
    return false;
  }
  if (key === 'Up') {
    moveEditorCompletion(-1);
    return true;
  }
  if (key === 'Down') {
    moveEditorCompletion(1);
    return true;
  }
  if (key === 'Enter' || key === 'Tab') {
    return acceptEditorCompletion();
  }
  if (key === 'Esc') {
    hideEditorCompletion();
    return true;
  }
  return false;
}

function updateEditorCompletion(force) {
  if (!editor || state.kind !== 'markdown') {
    hideEditorCompletion();
    return;
  }
  if (!force && !editor.hasFocus()) {
    hideEditorCompletion();
    return;
  }
  const context = htmlCompletionContext(editor);
  if (!context) {
    hideEditorCompletion();
    return;
  }
  const items = completionItemsForContext(context);
  if (!items.length) {
    hideEditorCompletion();
    return;
  }
  showEditorCompletion(context, items);
}

function scheduleEditorCompletionUpdate(force, delay) {
  clearTimeout(completionTimer);
  completionTimer = setTimeout(() => {
    completionTimer = null;
    updateEditorCompletion(!!force);
  }, delay == null ? 25 : delay);
}

const mermaidCache = new Map();
let mermaidSeq = 0;

function slugify(text) {
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 72);
  return slug || 'section';
}

const TASK_LINE_RE = /(^|\n)[ \t]*(?:>[ \t]*)*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\](?=\s|$)/m;

function normalizeTaskLine(line) {
  return line.replace(/^(\s*>\s?)+/, '').trim();
}

function taskSourceForEditor(source) {
  const previewSource = stripFrontmatter(source);
  const removed = source.slice(0, source.length - previewSource.length);
  return {
    source: previewSource,
    offset: (removed.match(/\n/g) || []).length,
  };
}

function buildTaskMap(source, lineOffset) {
  if (!window.marked || !TASK_LINE_RE.test(source)) return [];
  let tokens;
  try {
    tokens = window.marked.lexer(source);
  } catch (e) {
    return [];
  }

  const tasks = [];
  const walk = (tokenList, depth) => {
    for (const token of tokenList || []) {
      if (token.type === 'list') {
        for (const item of token.items || []) {
          if (item.task) {
            tasks.push({
              rawFirst: normalizeTaskLine((item.raw || '').split('\n')[0]),
              checked: !!item.checked,
              depth,
            });
          }
          if (item.tokens) walk(item.tokens, depth + 1);
          if (item.items) walk(item.items, depth + 1);
        }
      } else if (token.tokens) {
        walk(token.tokens, depth + 1);
      }
    }
  };
  walk(tokens, 0);

  const lines = source.split('\n');
  const fenced = new Set();
  let fence = null;
  lines.forEach((line, index) => {
    if (fence) {
      fenced.add(index);
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
        fence = null;
      }
      return;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      fence = { ch: open[1][0], len: open[1].length };
      fenced.add(index);
    }
  });

  const entries = [];
  let cursor = 0;
  for (const task of tasks) {
    let found = -1;
    for (let i = cursor; i < lines.length; i++) {
      if (fenced.has(i)) continue;
      const line = lines[i];
      if (normalizeTaskLine(line) !== task.rawFirst) continue;
      // A top-level task indented by four spaces is likely an indented code block.
      if (task.depth === 0 && /^( {4,}|\t)/.test(line.replace(/^(\s*>\s?)+/, ''))) continue;
      const marker = line.match(/\[([ xX])\]/);
      if (!marker) continue;
      if ((marker[1].toLowerCase() === 'x') !== task.checked) continue;
      found = i;
      break;
    }
    if (found === -1) continue;
    const line = lines[found];
    const marker = line.match(/\[([ xX])\]/);
    if (!marker) continue;
    entries.push({
      line: found + (lineOffset || 0),
      ch: marker.index + 1,
      checked: task.checked,
      rawFirst: task.rawFirst,
    });
    cursor = found + 1;
  }
  return entries;
}

function enhancePreview() {
  const used = new Set();
  dom.preview.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((h) => {
    const base = slugify(h.textContent);
    let id = base;
    let k = 2;
    while (used.has(id)) id = `${base}-${k++}`;
    used.add(id);
    h.id = id;
    const anchor = document.createElement('a');
    anchor.className = 'heading-anchor';
    anchor.href = '#' + id;
    anchor.textContent = '#';
    anchor.setAttribute('aria-hidden', 'true');
    anchor.tabIndex = -1;
    h.appendChild(anchor);
  });

  dom.preview.querySelectorAll('ul, ol').forEach((list) => {
    if (list.querySelector(':scope > li > input[type="checkbox"]')) list.classList.add('task-list');
  });
  dom.preview.querySelectorAll('li').forEach((li) => {
    if (li.querySelector(':scope > input[type="checkbox"]')) li.classList.add('task-item');
  });

  dom.preview.querySelectorAll('input').forEach((input) => {
    if (input.type !== 'checkbox') input.remove();
  });
  dom.preview.querySelectorAll('input[type="checkbox"]').forEach((input) => {
    input.disabled = true;
    input.removeAttribute('data-task-index');
  });
  let taskIndex = 0;
  dom.preview.querySelectorAll('li.task-item > input[type="checkbox"]').forEach((input) => {
    const task = state.taskMap[taskIndex];
    if (task && input.checked === task.checked) {
      input.disabled = false;
      input.removeAttribute('disabled');
      input.tabIndex = 0;
      input.setAttribute('data-task-index', String(taskIndex));
      input.title = 'Toggle task';
      const itemText = input.parentElement
        ? input.parentElement.textContent.replace(/\s+/g, ' ').trim().slice(0, 80)
        : '';
      input.setAttribute('aria-label', itemText ? 'Toggle: ' + itemText : 'Toggle task');
    }
    taskIndex++;
  });
  if (state.taskFocus !== null) {
    const focusIndex = state.taskFocus;
    state.taskFocus = null;
    const inputs = dom.preview.querySelectorAll('li.task-item > input[type="checkbox"]');
    const target = inputs[focusIndex];
    if (target && !target.disabled) target.focus({ preventScroll: true });
  }

  dom.preview.querySelectorAll('a[href]').forEach((a) => {
    a.setAttribute('rel', 'noopener noreferrer');
  });

  dom.preview.querySelectorAll('img').forEach((img) => {
    img.loading = 'lazy';
    img.decoding = 'async';
  });
}

async function renderMath(chunks, token) {
  if (!chunks.length) return;
  const nodes = dom.preview.querySelectorAll('.math-tex');
  if (!nodes.length) return;
  try {
    await ensureKatex();
  } catch (e) {
    showToast('Math library could not be loaded', 'error');
    return;
  }
  if (token !== state.renderToken) return;
  nodes.forEach((el) => {
    const idx = Number(el.getAttribute('data-math-index'));
    const math = chunks[idx];
    if (!math) return;
    try {
      window.katex.render(math.tex, el, {
        displayMode: math.display,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'htmlAndMathml',
      });
    } catch (e) {
      el.textContent = math.tex;
      el.classList.add('math-error');
    }
  });
}

function mermaidError(host, error, source) {
  host.classList.remove('loading');
  host.classList.add('error');
  host.textContent = '';
  const title = document.createElement('div');
  title.className = 'mermaid-error-title i18n-ui';
  title.textContent = 'Mermaid diagram error';
  const detail = document.createElement('div');
  detail.className = 'mermaid-error-detail';
  detail.textContent = String((error && (error.message || error.str)) || error || 'Invalid diagram');
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = source;
  pre.appendChild(code);
  host.append(title, detail, pre);
}

function uniquifyMermaidSvg(svg) {
  const id = 'mermaid-' + (++mermaidSeq);
  return svg.replace(/mermaid-\d+/g, id);
}

async function renderOneMermaid(host, source, token) {
  const key = state.theme + '\u0000' + source;
  if (mermaidCache.has(key)) {
    host.classList.remove('loading');
    host.innerHTML = uniquifyMermaidSvg(mermaidCache.get(key));
    host.setAttribute('data-rendered', '1');
    return;
  }
  try {
    const id = 'mermaid-' + (++mermaidSeq);
    const result = await window.mermaid.render(id, source);
    const svg = result && result.svg;
    if (!svg) throw new Error('No diagram was produced');
    if (mermaidCache.size > 90) mermaidCache.clear();
    mermaidCache.set(key, svg);
    if (token === state.renderToken && host.isConnected) {
      host.classList.remove('loading');
      host.innerHTML = svg;
      host.setAttribute('data-rendered', '1');
    }
  } catch (err) {
    if (token === state.renderToken && host.isConnected) mermaidError(host, err, source);
  }
}

async function renderMermaidBlocks(token) {
  const blocks = Array.from(dom.preview.querySelectorAll('pre > code'));
  const diagrams = blocks.filter((code) => /(^|\s)language-mermaid(\s|$)/.test(code.className));
  if (!diagrams.length) return;

  diagrams.forEach((code) => {
    const pre = code.parentElement;
    const host = document.createElement('div');
    host.className = 'mermaid loading';
    host.textContent = 'Rendering diagram…';
    host.setAttribute('data-src', code.textContent);
    for (const name of ['data-source-line', 'data-source-end-line']) {
      if (pre.hasAttribute(name)) host.setAttribute(name, pre.getAttribute(name));
    }
    pre.replaceWith(host);
  });

  try {
    await ensureMermaid();
  } catch (e) {
    dom.preview.querySelectorAll('.mermaid.loading').forEach((host) => {
      mermaidError(host, new Error('Diagram library could not be loaded'), host.getAttribute('data-src') || '');
    });
    return;
  }
  if (token !== state.renderToken) return;

  const hosts = Array.from(dom.preview.querySelectorAll('.mermaid[data-src]'));
  await Promise.all(hosts.map((host) => renderOneMermaid(host, host.getAttribute('data-src'), token)));
}

function decorateCodeBlocks() {
  dom.preview.querySelectorAll('pre').forEach((pre) => {
    if (pre.closest('.mermaid') || pre.parentElement.classList.contains('codeblock')) return;
    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn i18n-ui';
    btn.textContent = 'Copy';
    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      const target = pre.querySelector('code') || pre;
      const ok = await copyText(target.innerText.replace(/\n$/, ''));
      btn.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
    });
    wrap.appendChild(btn);
  });
}

function highlightCode(token) {
  const codes = Array.from(dom.preview.querySelectorAll('pre > code'))
    .filter((code) => !/language-mermaid/.test(code.className));
  if (!codes.length) return;
  ensureHljs()
    .then(() => {
      if (token !== state.renderToken) return;
      codes.forEach((code) => {
        if (!code.isConnected) return;
        try { window.hljs.highlightElement(code); } catch (e) {}
      });
      if (state.previewSearch && state.previewSearch.open) {
        refreshPreviewSearch(true);
      }
    })
    .catch(() => {});
}

let renderTimer = null;
let renderLastAt = 0;
let lastPreviewRenderCost = 4;
let previewFinalizeTimer = null;
let previewFinalizeIdle = null;
let pendingPreviewFinalize = null;

function cancelRenderSchedule() {
  clearTimeout(renderTimer);
  renderTimer = null;
}

function cancelPreviewFinalizeTimers() {
  clearTimeout(previewFinalizeTimer);
  previewFinalizeTimer = null;
  if (previewFinalizeIdle != null) {
    if (window.cancelIdleCallback) window.cancelIdleCallback(previewFinalizeIdle);
    else clearTimeout(previewFinalizeIdle);
    previewFinalizeIdle = null;
  }
}

function cancelPreviewFinalize() {
  cancelPreviewFinalizeTimers();
  pendingPreviewFinalize = null;
}

function schedulePreviewFinalize(delay) {
  cancelPreviewFinalizeTimers();
  if (!state.hasDoc) return;
  previewFinalizeTimer = setTimeout(() => {
    previewFinalizeTimer = null;
    const run = async () => {
      previewFinalizeIdle = null;
      const pending = pendingPreviewFinalize;
      pendingPreviewFinalize = null;
      if (!pending) return;
      if (pending.full) {
        await renderPreview(false);
        return;
      }
      if (pending.token !== state.renderToken) return;
      const taskSource =
        pending.taskSource || taskSourceForEditor(pending.source);
      state.taskMap = buildTaskMap(taskSource.source, taskSource.offset);
      const diagnostics = updateMarkdownDiagnostics(pending.source);
      updatePreviewDiagnosticsPanel(diagnostics);
      enhancePreview();
      await Promise.all([
        renderMath(pending.math, pending.token),
        renderMermaidBlocks(pending.token),
      ]);
      if (pending.token !== state.renderToken) return;
      decorateCodeBlocks();
      highlightCode(pending.token);
      invalidatePreviewSourceAnchors();
      applyFootnoteMarkers();
      if (state.kind === 'markdown') {
        updateWorkspaceDocumentToc(markdownTocFromPreview());
      }
      if (
        !pending.resetScroll &&
        state.mode === 'split' &&
        editor &&
        editor.hasFocus()
      ) {
        syncFromEditor(true);
      }
      if (state.previewSearch && state.previewSearch.open) {
        refreshPreviewSearch(true);
      }
    };
    if (window.requestIdleCallback) {
      previewFinalizeIdle = window.requestIdleCallback(
        (deadline) => {
          if (!deadline.didTimeout && deadline.timeRemaining() < 2) {
            schedulePreviewFinalize(80);
            return;
          }
          run().catch(() => {});
        },
        { timeout: 500 }
      );
    } else {
      run().catch(() => {});
    }
  }, delay == null ? 280 : delay);
}

function scheduleRender(immediate) {
  if (!state.hasDoc) return;
  if (state.mode === 'edit') return;
  if (state.kind === 'todo' && state.todoSuppressRender) {
    cancelRenderSchedule();
    return;
  }
  if (immediate) {
    cancelRenderSchedule();
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderLastAt = performance.now();
      renderPreview(true);
    }, 0);
    return;
  }
  // Coalesce live input into short update ticks so the preview stays live
  // while typing without paying for a full render on every key press.
  if (renderTimer != null) return;
  const base = state.kind === 'dot' ? 220 : state.kind === 'markdown' ? 60 : 80;
  const interval = Math.max(base, Math.min(220, lastPreviewRenderCost * 5));
  const elapsed = performance.now() - renderLastAt;
  const delay = Math.max(8, interval - elapsed);
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderLastAt = performance.now();
    const live = state.kind === 'markdown';
    const started = performance.now();
    const result = renderPreview(false, { live });
    if (result && typeof result.then === 'function') {
      result
        .catch(() => {})
        .finally(() => {
          lastPreviewRenderCost = Math.max(1, performance.now() - started);
        });
    } else {
      lastPreviewRenderCost = Math.max(1, performance.now() - started);
    }
  }, delay);
}

/* ------------------------------------------------------------------ *
 * Graphviz DOT preview (interactive Vis.js network)
 * ------------------------------------------------------------------ */
const DOT_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
};

let dotNetwork = null;
let dotResizeObserver = null;
let dotPersist = null;
let dotLayoutChoice = 'graphviz';
let dotCurrent = null;

function dotEngine(source) {
  const match = source.match(/(?:^|\s)layout\s*=\s*"?([A-Za-z0-9]+)"?/);
  const engines = [
    'circo',
    'dot',
    'fdp',
    'neato',
    'osage',
    'patchwork',
    'sfdp',
    'twopi',
  ];
  return match && engines.includes(match[1].toLowerCase())
    ? match[1].toLowerCase()
    : 'dot';
}

function dotRenderOptions(engine, theme) {
  const colors = theme || dotTheme();
  return {
    format: 'svg',
    engine,
    graphAttributes: {
      bgcolor: colors.canvas,
      fontname: 'Noto Sans',
    },
    nodeAttributes: {
      fontname: 'Noto Sans',
      color: colors.border,
      fontcolor: colors.text,
      fillcolor: colors.filledFill,
    },
    edgeAttributes: {
      fontname: 'Noto Sans',
      color: colors.edge,
      fontcolor: colors.edgeText,
    },
  };
}

async function ensureVis() {
  if (!window.vis) await loadScript(ASSET_BASE + 'vendor/vis/vis-network.min.js');
  if (!window.vis || !window.vis.Network) {
    throw new Error('Graph visualization library could not be loaded');
  }
}

function dotLabelSource(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function dotDecodeEntities(text) {
  const entities = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    '#39': "'",
    apos: "'",
    nbsp: ' ',
  };
  return text.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (match, name) => {
    return entities[name.toLowerCase()] || match;
  });
}

// Vis.js can draw <b>, <i> and <code> markup on the canvas. Keep those tags,
// turn <br> and row/paragraph ends into line breaks, and strip the rest so DOT
// HTML-like labels never show raw markup.
function dotLabelMarkup(value) {
  let text = dotLabelSource(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:tr|div|p|li|table)>/gi, '\n')
    .replace(/<\/td>/gi, ' ');
  const kept = [];
  text = text.replace(/<(\/?)(b|i|code)\s*>/gi, (match, slash, name) => {
    kept.push('<' + (slash || '') + name.toLowerCase() + '>');
    return '\u0000' + (kept.length - 1) + '\u0000';
  });
  text = text.replace(/<\/?[^>]+>/g, '');
  text = dotDecodeEntities(text);
  text = text.replace(/\u0000(\d+)\u0000/g, (match, index) => kept[Number(index)]);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function dotLabelPlain(value) {
  return dotLabelMarkup(value)
    .replace(/<\/?(?:b|i|code)>/gi, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function dotLabelHasMarkup(value) {
  return /<\/?(?:b|i|code)>/i.test(value);
}

function dotGraphLabel(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const label = dotLabelSource(value).trim();
  if (!label || label === '\\N' || label === '\\E') return fallback;
  return label.replace(/\\n/g, '\n');
}

function dotNodeShape(shape) {
  switch (String(shape || '').toLowerCase()) {
    case 'circle':
    case 'point':
      return 'dot';
    case 'ellipse':
      return 'ellipse';
    case 'diamond':
    case 'mdiamond':
      return 'diamond';
    case 'plaintext':
    case 'none':
      return 'text';
    case 'triangle':
      return 'triangle';
    case 'hexagon':
      return 'hexagon';
    case 'star':
      return 'star';
    default:
      return 'box';
  }
}

function dotParsePosition(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split(',').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
    return null;
  }
  // Graphviz's Y axis points up; Vis.js's points down.
  return { x: parts[0], y: -parts[1] };
}

function dotTheme(darkTheme) {
  const dark = typeof darkTheme === 'boolean' ? darkTheme : state.theme === 'dark';
  return dark
    ? {
        dark,
        canvas: '#151a21',
        nodeFill: '#0e1116',
        filledFill: '#1d242e',
        border: '#7cb7ff',
        text: '#e6edf3',
        edge: '#a0aab6',
        edgeText: '#a0aab6',
        edgeBackground: '#151a21',
      }
    : {
        dark,
        canvas: '#f7f8fa',
        nodeFill: '#ffffff',
        filledFill: '#eef1f5',
        border: '#2b74cd',
        text: '#1b1f24',
        edge: '#59626d',
        edgeText: '#59626d',
        edgeBackground: '#f7f8fa',
      };
}

// Pick the theme's default palette, but let a background colour explicitly set
// in the DOT source decide whether the graph should read as dark or light.
function dotGraphTheme(graph) {
  const theme = dotTheme();
  if (!graph || !graph.backgroundColor) return theme;
  const readable = dotReadableText(graph.backgroundColor, theme.text);
  return dotTheme(readable === '#e6edf3');
}

function dotSourceTheme(source) {
  const theme = dotTheme();
  const match = String(source || '').match(
    /\bbgcolor\s*=\s*(?:"([^"]+)"|'([^']+)'|([#A-Za-z0-9().,%]+))/i
  );
  if (!match) return theme;
  const value = (match[1] || match[2] || match[3] || '').trim();
  const readable = dotReadableText(value, null);
  if (!readable) return theme;
  return dotTheme(readable === '#e6edf3');
}

let dotColorCanvas = null;

function dotColorChannels(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || /^transparent$/i.test(text)) return null;
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const value = hex[1].length === 3
      ? hex[1]
          .split('')
          .map((part) => part + part)
          .join('')
      : hex[1];
    return {
      r: parseInt(value.slice(0, 2), 16),
      g: parseInt(value.slice(2, 4), 16),
      b: parseInt(value.slice(4, 6), 16),
      a: 1,
    };
  }
  if (typeof document === 'undefined') return null;
  if (!dotColorCanvas) dotColorCanvas = document.createElement('canvas');
  const context = dotColorCanvas.getContext('2d');
  if (!context) return null;
  const sentinel = '#010203';
  context.fillStyle = sentinel;
  context.fillStyle = text;
  const normalized = context.fillStyle;
  if (normalized === sentinel && text.toLowerCase() !== sentinel) return null;
  const normalizedHex = normalized.match(/^#([0-9a-f]{6})$/i);
  if (normalizedHex) {
    const value = normalizedHex[1];
    return {
      r: parseInt(value.slice(0, 2), 16),
      g: parseInt(value.slice(2, 4), 16),
      b: parseInt(value.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgb = normalized.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i
  );
  if (!rgb) return null;
  return {
    r: Number(rgb[1]),
    g: Number(rgb[2]),
    b: Number(rgb[3]),
    a: rgb[4] === undefined ? 1 : Number(rgb[4]),
  };
}

function dotReadableText(fill, fallback) {
  const color = dotColorChannels(fill);
  if (!color || color.a === 0) return fallback;
  const luminance = 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
  return luminance > 150 ? '#1b1f24' : '#e6edf3';
}

function dotEdgeColor(edge) {
  if (typeof edge.color === 'string') return edge.color;
  for (const op of edge._draw_ || []) {
    if (op && op.op === 'c' && typeof op.color === 'string') return op.color;
  }
  return null;
}

function dotGraphFromJson(data) {
  const nodeMap = new Map();
  const nodes = [];
  for (const object of data.objects || []) {
    if (object.pos === undefined) continue;
    const id = String(object._gvid);
    const name = String(object.name == null ? id : object.name);
    const label = dotGraphLabel(object.label, name);
    const style = String(object.style || '').toLowerCase();
    const filled = style.includes('filled');
    let fill = null;
    if (
      filled &&
      typeof object.fillcolor === 'string' &&
      object.fillcolor !== '#fffffe00' &&
      object.fillcolor !== 'transparent'
    ) {
      fill = object.fillcolor;
    }
    let border = object.color;
    if (Array.isArray(border)) border = border[0];
    if (typeof border !== 'string' || !border) border = null;
    const fontColor =
      typeof object.fontcolor === 'string' ? object.fontcolor : null;
    const width = Number.parseFloat(object.width);
    const height = Number.parseFloat(object.height);
    const plainLabel = dotLabelPlain(label);
    const node = {
      id,
      name,
      label,
      plainLabel,
      filled,
      fill,
      border,
      fontColor,
      shape: dotNodeShape(object.shape),
      position: dotParsePosition(object.pos),
      width: Number.isFinite(width) ? width * 72 : null,
      height: Number.isFinite(height) ? height * 72 : null,
      rounded: style.includes('rounded'),
      dashed: style.includes('dashed'),
      title: name === plainLabel ? name : name + '\n' + plainLabel,
    };
    nodeMap.set(id, node);
    nodes.push(node);
  }

  const edges = [];
  (data.edges || []).forEach((edge, index) => {
    const from = String(edge.tail);
    const to = String(edge.head);
    const fromNode = nodeMap.get(from);
    const toNode = nodeMap.get(to);
    if (!fromNode || !toNode) return;
    const label = dotGraphLabel(edge.label, '');
    const id = 'e' + (edge._gvid == null ? index : edge._gvid);
    const plainLabel = dotLabelPlain(label);
    edges.push({
      id,
      from,
      to,
      label,
      plainLabel,
      color: dotEdgeColor(edge) || null,
      fontColor:
        typeof edge.fontcolor === 'string' ? edge.fontcolor : null,
      title:
        fromNode.plainLabel +
        ' → ' +
        toNode.plainLabel +
        (plainLabel ? '\n' + plainLabel : ''),
    });
  });

  let backgroundColor = null;
  if (typeof data.bgcolor === 'string') {
    const color = data.bgcolor.trim();
    if (color && color !== 'transparent' && color !== '#fffffe00') {
      backgroundColor = color;
    }
  }

  return {
    nodes,
    edges,
    nodeMap,
    backgroundColor,
    rankdir: String(data.rankdir || 'TB').toUpperCase(),
    directed: !!data.directed,
  };
}

function dotHierarchicalDirection(rankdir) {
  switch (rankdir) {
    case 'LR':
      return 'LR';
    case 'RL':
      return 'RL';
    case 'BT':
      return 'DU';
    default:
      return 'UD';
  }
}

function dotBuildNodes(graph, layout) {
  const theme = dotGraphTheme(graph);
  return graph.nodes.map((node, index) => {
    const fill = node.filled ? node.fill || theme.filledFill : theme.nodeFill;
    const border = node.border || theme.border;
    const fontColor =
      node.fontColor ||
      (node.fill ? dotReadableText(node.fill, theme.text) : theme.text);
    const label = dotLabelMarkup(node.label);
    const result = {
      id: node.id,
      label,
      title: escapeHtml(node.title || node.plainLabel || node.label),
      shape: node.shape,
      borderWidth: 1.4,
      borderWidthSelected: 2,
      font: {
        face: 'Noto Sans',
        size: 11,
        color: fontColor,
        multi: dotLabelHasMarkup(label) ? 'html' : false,
      },
      color: {
        background: fill,
        border,
        highlight: { background: fill, border: '#3584e4' },
        hover: { background: fill, border: theme.border },
      },
    };
    if (node.rounded) {
      result.shapeProperties = { borderRadius: 6 };
    }
    if (node.dashed) {
      result.shapeProperties = Object.assign({}, result.shapeProperties, {
        borderDashes: [5, 5],
      });
    }
    if (layout === 'graphviz' && node.position) {
      result.x = node.position.x;
      result.y = node.position.y;
      result.fixed = { x: true, y: true };
      if (node.width) result.width = node.width;
      if (node.height) result.height = node.height;
    } else if (layout === 'circular') {
      const count = graph.nodes.length;
      const radius = Math.max(220, count * 34);
      const angle = (2 * Math.PI * index) / Math.max(1, count);
      result.x = Math.cos(angle) * radius;
      result.y = Math.sin(angle) * radius;
      result.fixed = { x: true, y: true };
    } else {
      result.margin = { top: 10, bottom: 10, left: 14, right: 14 };
    }
    return result;
  });
}

function dotBuildEdges(graph, layout) {
  const theme = dotGraphTheme(graph);
  const labelBackground = graph.backgroundColor || theme.edgeBackground;
  const direction = dotHierarchicalDirection(graph.rankdir);
  return graph.edges.map((edge) => {
    const label = dotLabelMarkup(edge.label || '');
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      label: label || undefined,
      title: escapeHtml(edge.title || edge.plainLabel || edge.label || ''),
      width: 1.3,
      selectionWidth: 2.2,
      hoverWidth: 1.8,
      arrows: {
        to: { enabled: graph.directed, scaleFactor: 0.7 },
        from: { enabled: false },
      },
      color: {
        color: edge.color || theme.edge,
        highlight: '#3584e4',
        hover: theme.border,
      },
      font: {
        face: 'Noto Sans',
        size: 9,
        color: edge.fontColor || theme.edgeText,
        background: labelBackground,
        strokeWidth: 0,
        align: 'horizontal',
        multi: dotLabelHasMarkup(label) ? 'html' : false,
      },
      smooth: {
        enabled: true,
        type: layout === 'hierarchical' ? 'cubicBezier' : 'dynamic',
        roundness: 0.45,
        forceDirection:
          direction === 'LR' || direction === 'RL' ? 'horizontal' : 'vertical',
      },
    };
  });
}

function dotNetworkOptions(graph, layout) {
  const theme = dotGraphTheme(graph);
  const direction = dotHierarchicalDirection(graph.rankdir);
  const options = {
    autoResize: true,
    nodes: {
      borderWidth: 1.4,
      borderWidthSelected: 2,
      font: { face: 'Noto Sans', size: 11, color: theme.text },
    },
    edges: {
      selectionWidth: 2.2,
      hoverWidth: 1.8,
    },
    interaction: {
      hover: true,
      tooltipDelay: 160,
      navigationButtons: false,
      keyboard: false,
      multiselect: true,
    },
    layout: {
      improvedLayout: layout === 'force' || layout === 'hierarchical',
    },
    physics: { enabled: false },
  };
  if (layout === 'hierarchical') {
    options.layout.hierarchical = {
      enabled: true,
      direction,
      sortMethod: 'directed',
      levelSeparation: 130,
      nodeSpacing: 110,
      treeSpacing: 160,
      blockShifting: true,
      edgeMinimization: true,
      parentCentralization: true,
    };
    options.physics = {
      enabled: true,
      hierarchicalRepulsion: {
        nodeDistance: 130,
        centralGravity: 0,
        springLength: 110,
        springConstant: 0.01,
        damping: 0.09,
      },
      stabilization: {
        enabled: true,
        iterations: 400,
        updateInterval: 25,
        fit: true,
      },
    };
  } else if (layout === 'force') {
    options.physics = {
      enabled: true,
      barnesHut: {
        gravitationalConstant: -9000,
        centralGravity: 0.25,
        springLength: 110,
        springConstant: 0.04,
        damping: 0.08,
        avoidOverlap: 0.15,
      },
      stabilization: {
        enabled: true,
        iterations: 500,
        updateInterval: 25,
        fit: true,
      },
    };
  }
  return options;
}

function saveDotView() {
  if (!dotNetwork || !dotCurrent) return;
  dotPersist = {
    layout: dotCurrent.layout,
    position: dotNetwork.getViewPosition(),
    scale: dotNetwork.getScale(),
  };
}

function cleanupDotNetwork() {
  if (dotResizeObserver) {
    dotResizeObserver.disconnect();
    dotResizeObserver = null;
  }
  if (dotNetwork) {
    try {
      dotNetwork.destroy();
    } catch (e) {}
    dotNetwork = null;
  }
}

function mountDotNetwork() {
  if (!dotCurrent) return;
  cleanupDotNetwork();
  const { graph, canvas } = dotCurrent;
  const layout = dotLayoutChoice;
  dotCurrent.layout = layout;
  canvas.className = 'dot-canvas';
  canvas.style.background = graph.backgroundColor || '';
  canvas.textContent = '';

  const nodes = dotBuildNodes(graph, layout);
  const edges = dotBuildEdges(graph, layout);
  const options = dotNetworkOptions(graph, layout);
  dotNetwork = new window.vis.Network(
    canvas,
    {
      nodes: new window.vis.DataSet(nodes),
      edges: new window.vis.DataSet(edges),
    },
    options
  );

  const applyView = () => {
    if (!dotNetwork) return;
    if (dotPersist && dotPersist.layout === layout) {
      dotNetwork.moveTo({
        position: dotPersist.position,
        scale: dotPersist.scale,
        animation: false,
      });
    } else {
      dotNetwork.fit({ animation: false, maxZoomLevel: 1.5 });
    }
  };
  if (layout === 'force' || layout === 'hierarchical') {
    dotNetwork.once('stabilized', applyView);
  } else {
    applyView();
    // Vis sometimes measures the canvas before the pane has its final size.
    const network = dotNetwork;
    window.setTimeout(() => {
      if (dotNetwork !== network || !dotCurrent || dotCurrent.layout !== layout) return;
      applyView();
    }, 40);
  }
  dotNetwork.on('zoom', saveDotView);
  dotNetwork.on('dragEnd', saveDotView);

  if (typeof ResizeObserver !== 'undefined') {
    dotResizeObserver = new ResizeObserver(() => {
      if (!dotNetwork) return;
      try {
        dotNetwork.redraw();
      } catch (e) {}
    });
    dotResizeObserver.observe(canvas);
  }
  syncDotControls();
  updateStats();
}

function dotSearchData(graph) {
  const items = [];
  graph.nodes.forEach((node) => {
    const label = node.plainLabel || node.label;
    items.push({
      type: 'node',
      id: node.id,
      label,
      display: label.replace(/\n/g, ' '),
      sub: node.name !== label ? node.name : '',
      search: (label + ' ' + node.name).toLowerCase(),
    });
  });
  graph.edges.forEach((edge) => {
    const from = graph.nodeMap.get(edge.from);
    const to = graph.nodeMap.get(edge.to);
    const fromLabel = from ? (from.plainLabel || from.label).replace(/\n/g, ' ') : edge.from;
    const toLabel = to ? (to.plainLabel || to.label).replace(/\n/g, ' ') : edge.to;
    const label = edge.plainLabel || edge.label || '';
    items.push({
      type: 'edge',
      id: edge.id,
      from: edge.from,
      to: edge.to,
      label,
      display: fromLabel + ' → ' + toLabel,
      sub: label ? label.replace(/\n/g, ' ') : '',
      search: (
        label +
        ' ' +
        (from ? from.plainLabel || from.label : '') +
        ' ' +
        (to ? to.plainLabel || to.label : '')
      ).toLowerCase(),
    });
  });
  return items;
}

function dotLayoutShortLabel() {
  switch (dotLayoutChoice) {
    case 'hierarchical':
      return 'Hierarchical';
    case 'force':
      return 'Force';
    case 'circular':
      return 'Circular';
    default:
      return 'Graphviz';
  }
}

function dotLayoutLabel() {
  if (dotLayoutChoice !== 'graphviz') return dotLayoutShortLabel();
  const engine = dotCurrent && dotCurrent.graph ? dotCurrent.graph.engine : null;
  return engine ? 'Graphviz · ' + engine : 'Graphviz';
}

function updateDotLayoutPanel() {
  if (!dom.dotLayoutPanel) return;
  dom.dotLayoutPanel.querySelectorAll('[data-dot-layout]').forEach((button) => {
    const active =
      button.getAttribute('data-dot-layout') === dotLayoutChoice;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function closeDotPanels() {
  if (dom.dotLayoutPanel) dom.dotLayoutPanel.hidden = true;
  if (dom.dotSearchPanel) dom.dotSearchPanel.hidden = true;
  if (dom.dotLayoutBtn) dom.dotLayoutBtn.setAttribute('aria-expanded', 'false');
  if (dom.dotSearchBtn) dom.dotSearchBtn.setAttribute('aria-expanded', 'false');
}

function openDotLayoutPanel() {
  if (!dotCurrent || !dom.dotLayoutPanel) return;
  closeCsvPanel();
  closeDotPanels();
  updateDotLayoutPanel();
  dom.dotLayoutPanel.hidden = false;
  dom.dotLayoutBtn.setAttribute('aria-expanded', 'true');
  const active =
    dom.dotLayoutPanel.querySelector('.dot-layout-option.is-active') ||
    dom.dotLayoutPanel.querySelector('.dot-layout-option');
  if (active) active.focus({ preventScroll: true });
}

function toggleDotLayoutPanel() {
  if (!dom.dotLayoutPanel) return;
  if (dom.dotLayoutPanel.hidden) openDotLayoutPanel();
  else closeDotPanels();
}

function openDotSearchPanel() {
  if (!dotCurrent || !dom.dotSearchPanel) return;
  closeCsvPanel();
  closeDotPanels();
  dom.dotSearchPanel.hidden = false;
  dom.dotSearchBtn.setAttribute('aria-expanded', 'true');
  dom.dotSearchInput.focus({ preventScroll: true });
  if (dom.dotSearchInput.value.trim()) renderDotSearchResults();
}

function toggleDotSearchPanel() {
  if (!dom.dotSearchPanel) return;
  if (dom.dotSearchPanel.hidden) openDotSearchPanel();
  else closeDotPanels();
}

function updateDotSearchActive() {
  if (!dotCurrent || !dom.dotSearchResults) return;
  const buttons = dom.dotSearchResults.querySelectorAll('.dot-search-result');
  buttons.forEach((button, index) => {
    button.classList.toggle('is-active', index === dotCurrent.searchActive);
  });
  const active = buttons[dotCurrent.searchActive];
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function renderDotSearchResults() {
  if (!dotCurrent || !dom.dotSearchInput || !dom.dotSearchResults) return;
  const query = dom.dotSearchInput.value.trim().toLowerCase();
  dom.dotSearchResults.replaceChildren();
  dotCurrent.searchMatches = [];
  dotCurrent.searchActive = -1;
  if (!query) {
    dom.dotSearchResults.hidden = true;
    return;
  }
  const matches = (dotCurrent.searchItems || [])
    .filter((item) => item.search.includes(query))
    .slice(0, 20);
  dotCurrent.searchMatches = matches;
  if (!matches.length) {
    const empty = document.createElement('div');
    empty.className = 'dot-search-empty';
    empty.textContent = 'No matching nodes or edges';
    dom.dotSearchResults.appendChild(empty);
    dom.dotSearchResults.hidden = false;
    return;
  }
  dotCurrent.searchActive = 0;
  matches.forEach((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dot-search-result';
    const kind = document.createElement('span');
    kind.className = 'dot-result-kind';
    kind.textContent = item.type === 'node' ? 'Node' : 'Edge';
    const main = document.createElement('span');
    main.className = 'dot-result-main';
    const title = document.createElement('strong');
    title.textContent = item.display;
    main.appendChild(title);
    if (item.sub) {
      const sub = document.createElement('span');
      sub.textContent = item.sub;
      main.appendChild(sub);
    }
    button.append(kind, main);
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      chooseDotSearchResult(item);
    });
    dom.dotSearchResults.appendChild(button);
  });
  dom.dotSearchResults.hidden = false;
  updateDotSearchActive();
}

function chooseDotSearchResult(item) {
  if (!dotCurrent || !dotNetwork) return;
  closeDotPanels();
  if (dom.dotSearchBtn) dom.dotSearchBtn.focus({ preventScroll: true });
  if (item.type === 'node') {
    dotNetwork.selectNodes([item.id]);
    dotNetwork.focus(item.id, {
      scale: 1.2,
      animation: { duration: 400, easingFunction: 'easeInOutQuad' },
    });
  } else {
    dotNetwork.selectEdges([item.id]);
    dotNetwork.fit({
      nodes: [item.from, item.to],
      minZoomLevel: 0.2,
      maxZoomLevel: 2,
      animation: { duration: 400, easingFunction: 'easeInOutQuad' },
    });
  }
  dotNetwork.once('animationFinished', saveDotView);
}

function dotZoom(factor) {
  if (!dotNetwork) return;
  const scale = Math.max(0.1, Math.min(4, dotNetwork.getScale() * factor));
  dotNetwork.moveTo({
    position: dotNetwork.getViewPosition(),
    scale,
    animation: { duration: 180, easingFunction: 'easeInOutQuad' },
  });
}

function dotFit() {
  if (!dotNetwork) return;
  dotPersist = null;
  dotNetwork.fit({
    maxZoomLevel: 1.5,
    animation: { duration: 300, easingFunction: 'easeInOutQuad' },
  });
}

function setupDotControls() {
  if (!dom.dotLayoutBtn) return;
  dom.dotLayoutBtn.addEventListener('click', toggleDotLayoutPanel);
  dom.dotSearchBtn.addEventListener('click', toggleDotSearchPanel);
  dom.dotZoomOut.addEventListener('click', () => dotZoom(0.8));
  dom.dotZoomIn.addEventListener('click', () => dotZoom(1.25));
  dom.dotFit.addEventListener('click', dotFit);

  dom.dotLayoutPanel.addEventListener('click', (event) => {
    const option = event.target.closest('[data-dot-layout]');
    if (!option) return;
    const value = option.getAttribute('data-dot-layout');
    if (!['graphviz', 'hierarchical', 'force', 'circular'].includes(value)) return;
    dotLayoutChoice = value;
    dotPersist = null;
    closeDotPanels();
    if (dotNetwork) mountDotNetwork();
    updateStats();
  });

  dom.dotSearchInput.addEventListener('input', renderDotSearchResults);
  dom.dotSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDotPanels();
      dom.dotSearchBtn.focus({ preventScroll: true });
      return;
    }
    if (!dotCurrent || !dotCurrent.searchMatches.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      dotCurrent.searchActive =
        (dotCurrent.searchActive + 1) % dotCurrent.searchMatches.length;
      updateDotSearchActive();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      dotCurrent.searchActive =
        (dotCurrent.searchActive - 1 + dotCurrent.searchMatches.length) %
        dotCurrent.searchMatches.length;
      updateDotSearchActive();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = dotCurrent.searchMatches[dotCurrent.searchActive];
      if (item) chooseDotSearchResult(item);
    }
  });

  document.addEventListener(
    'mousedown',
    (event) => {
      if (dom.dotLayoutPanel.hidden && dom.dotSearchPanel.hidden) return;
      if (
        event.target.closest(
          '#dot-layout-panel, #dot-layout-btn, #dot-search-panel, #dot-search-btn'
        )
      ) {
        return;
      }
      closeDotPanels();
    },
    true
  );
}

function syncDotControls() {
  if (!dom.dotLayoutBtn) return;
  const isDot = state.kind === 'dot';
  const buttons = [
    dom.dotLayoutBtn,
    dom.dotSearchBtn,
    dom.dotZoomOut,
    dom.dotZoomIn,
    dom.dotFit,
  ];
  buttons.forEach((button) => {
    button.hidden = !isDot;
  });
  if (!isDot) {
    closeDotPanels();
    if (dom.dotSearchInput) dom.dotSearchInput.value = '';
    if (dom.dotSearchResults) {
      dom.dotSearchResults.replaceChildren();
      dom.dotSearchResults.hidden = true;
    }
    return;
  }
  const hasGraph = !!(dotCurrent && dotCurrent.graph);
  dom.dotLayoutBtn.disabled = !hasGraph;
  dom.dotSearchBtn.disabled = !hasGraph;
  dom.dotZoomOut.disabled = !dotNetwork;
  dom.dotZoomIn.disabled = !dotNetwork;
  dom.dotFit.disabled = !dotNetwork;
  dom.dotLayoutBtn.title = 'Graph layout: ' + dotLayoutLabel();
  updateDotLayoutPanel();
}

function showDotError(host, error, source) {
  host.classList.remove('loading', 'rendered');
  host.classList.add('error');
  host.textContent = '';
  const title = document.createElement('div');
  title.className = 'dot-error-title';
  title.textContent = 'Graphviz error';
  const detail = document.createElement('div');
  detail.className = 'dot-error-detail';
  detail.textContent = String((error && error.message) || error || 'Invalid DOT source');
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = source;
  pre.appendChild(code);
  host.append(title, detail, pre);
}

async function buildDotStaticSvg(source) {
  const viz = await ensureViz();
  const engine = dotEngine(source);
  const result = viz.render(source, dotRenderOptions(engine, dotSourceTheme(source)));
  if (result.status !== 'success') {
    const details = (result.errors || [])
      .map((item) => item && item.message)
      .filter(Boolean)
      .join('\n');
    throw new Error(details || 'Invalid DOT source');
  }
  const svg = window.DOMPurify.sanitize(result.output, DOT_SANITIZE_CONFIG);
  if (!svg) throw new Error('Graphviz returned an empty diagram');
  return svg;
}

async function renderDotPreview(source, token) {
  state.taskMap = [];
  cleanupDotNetwork();
  dotCurrent = null;
  closeDotPanels();
  syncDotControls();
  const resetView = state.resetScroll;
  if (resetView) dotPersist = null;
  const previousTop = dom.previewPane.scrollTop;
  const previousLeft = dom.previewPane.scrollLeft;

  const view = document.createElement('div');
  view.className = 'dot-view';
  const canvas = document.createElement('div');
  canvas.className = 'dot-canvas loading';
  canvas.textContent = 'Building graph…';
  view.appendChild(canvas);
  dom.preview.replaceChildren(view);

  if (state.resetScroll) {
    dom.previewPane.scrollTop = 0;
    dom.previewPane.scrollLeft = 0;
    state.resetScroll = false;
    state.pendingPreviewScroll = null;
  } else if (state.pendingPreviewScroll != null) {
    dom.previewPane.scrollTop = state.pendingPreviewScroll;
    dom.previewPane.scrollLeft = 0;
    state.pendingPreviewScroll = null;
  } else {
    dom.previewPane.scrollTop = previousTop;
    dom.previewPane.scrollLeft = previousLeft;
  }

  const text = source == null ? '' : source;
  if (!text.trim()) {
    canvas.classList.remove('loading');
    canvas.classList.add('empty');
    canvas.textContent = 'This DOT file is empty.';
    syncDotControls();
    updateStats();
    return;
  }

  const engine = dotEngine(text);
  try {
    const [viz] = await Promise.all([ensureViz(), ensureVis()]);
    if (token !== state.renderToken) return;
    const result = viz.render(text, { format: 'json0', engine });
    if (result.status !== 'success') {
      const details = (result.errors || [])
        .map((item) => item && item.message)
        .filter(Boolean)
        .join('\n');
      throw new Error(details || 'Invalid DOT source');
    }
    const graph = dotGraphFromJson(JSON.parse(result.output));
    graph.engine = engine;
    if (!graph.nodes.length) {
      canvas.classList.remove('loading');
      canvas.classList.add('empty');
      canvas.textContent = 'This DOT file has no nodes.';
      syncDotControls();
      updateStats();
      return;
    }
    if (token !== state.renderToken) return;
    dotCurrent = {
      graph,
      canvas,
      layout: dotLayoutChoice,
      searchItems: dotSearchData(graph),
      searchMatches: [],
      searchActive: -1,
    };
    if (!dom.dotSearchInput.value.trim()) {
      dom.dotSearchResults.hidden = true;
    } else if (!dom.dotSearchPanel.hidden) {
      renderDotSearchResults();
    }
    syncDotControls();
    mountDotNetwork();
  } catch (error) {
    if (token !== state.renderToken) return;
    cleanupDotNetwork();
    dotCurrent = null;
    closeDotPanels();
    showDotError(canvas, error, text);
    syncDotControls();
    updateStats();
  }
}

/* ------------------------------------------------------------------ *
 * Binary / unsupported files: read-only hex view
 * ------------------------------------------------------------------ */
const HEX_ROW_BYTES = 16;
const HEX_ROW_HEIGHT = 22;
const HEX_WINDOW_BYTES = 4 * 1024 * 1024;
const HEX_BUFFER_MIN_MB = 1;
const HEX_BUFFER_MAX_MB = 512;
const HEX_PRELOAD_BYTES = 512 * 1024;

function clampBinaryBufferMB(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback || 200;
  return Math.min(HEX_BUFFER_MAX_MB, Math.max(HEX_BUFFER_MIN_MB, Math.round(parsed)));
}

function binaryBufferBytes() {
  return state.binaryBufferMB * 1024 * 1024;
}

function binaryWindowBytes() {
  return Math.min(HEX_WINDOW_BYTES, binaryBufferBytes());
}

function base64ToBytes(text) {
  if (!text) return new Uint8Array(0);
  const decoded = atob(text);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) {
    bytes[index] = decoded.charCodeAt(index);
  }
  return bytes;
}

function formatByteSize(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let amount = bytes / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit++;
  }
  const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
  return `${amount.toFixed(digits)} ${units[unit]}`;
}

function parseByteCount(value) {
  const text = String(value == null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/,/g, '');
  if (!text) return null;
  if (/^0x[0-9a-f]+$/.test(text)) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/);
  if (!match) return null;
  const units = {
    b: 1,
    kb: 1000,
    kib: 1024,
    mb: 1000 * 1000,
    mib: 1024 * 1024,
    gb: 1000 * 1000 * 1000,
    gib: 1024 * 1024 * 1024,
  };
  const parsed = Number(match[1]) * units[match[2] || 'b'];
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : null;
}

function binaryFromPayload(data) {
  const bin = (data && data.binary) || {};
  let bytes = new Uint8Array(0);
  let error = data && data.ok === false ? String(data.error || 'Could not read the file') : '';
  if (!error) {
    try {
      bytes = base64ToBytes(bin.data || '');
    } catch (e) {
      error = 'Could not decode the binary data';
    }
  }
  return {
    request: Number(bin.request) || 0,
    offset: Number(bin.offset) || 0,
    length: Number(bin.length) || bytes.length,
    fileSize: Number(bin.fileSize) || 0,
    data: bytes,
    error,
  };
}

function binaryByteClass(value) {
  if (value === 0) return 'is-null';
  if (value === 0x20 || (value >= 0x09 && value <= 0x0d)) return 'is-space';
  if (value < 0x20 || value === 0x7f) return 'is-control';
  if (value < 0x7f) return 'is-print';
  return 'is-nonascii';
}

function binaryCharacter(value) {
  const cls = binaryByteClass(value);
  if (cls === 'is-null') return { text: '\u22c4', cls };
  if (value === 0x20) return { text: '&nbsp;', cls };
  if (cls === 'is-space') return { text: '_', cls };
  if (cls === 'is-control') return { text: '\u2022', cls };
  if (cls === 'is-nonascii') return { text: '\u00d7', cls };
  return { text: escapeHtml(String.fromCharCode(value)), cls };
}

function binaryOffsetDigits(bin) {
  return Math.max(8, Math.max(1, bin.fileSize).toString(16).length);
}

function binaryFormatOffset(value, digits) {
  return value.toString(16).padStart(digits, '0');
}

function binaryMatchAt(offset) {
  const match = state.binaryMatch;
  return !!match && offset >= match.offset && offset < match.offset + match.length;
}

function binarySelectionRange() {
  const selection = state.binarySelection;
  if (!selection) return null;
  return {
    start: Math.min(selection.anchor, selection.head),
    end: Math.max(selection.anchor, selection.head) + 1,
  };
}

function binarySelectedAt(offset) {
  const range = binarySelectionRange();
  return !!range && offset >= range.start && offset < range.end;
}

function binaryRowHtml(bin, row, offsetDigits) {
  const rowOffset = row * HEX_ROW_BYTES;
  const chunkStart = bin.offset;
  const chunkEnd = bin.offset + bin.length;
  let bytes = '';
  let characters = '';
  for (let index = 0; index < HEX_ROW_BYTES; index++) {
    if (index === 8) bytes += '<span class="hex-gap"></span>';
    const fileOffset = rowOffset + index;
    if (fileOffset >= chunkStart && fileOffset < chunkEnd) {
      const value = bin.data[fileOffset - chunkStart];
      const cls = binaryByteClass(value);
      const matched = binaryMatchAt(fileOffset);
      const selected = binarySelectedAt(fileOffset);
      let byteClass = 'hex-byte ' + cls;
      if (matched) byteClass += ' is-match';
      if (selected) byteClass += ' is-selected';
      bytes +=
        '<span class="' +
        byteClass +
        '" data-byte-offset="' +
        fileOffset +
        '">' +
        value.toString(16).padStart(2, '0') +
        '</span>';
      const character = binaryCharacter(value);
      let charClass = 'hex-char ' + character.cls;
      if (matched) charClass += ' is-match';
      if (selected) charClass += ' is-selected';
      characters +=
        '<span class="' +
        charClass +
        '" data-byte-offset="' +
        fileOffset +
        '">' +
        character.text +
        '</span>';
    } else {
      bytes += '<span class="hex-byte is-missing">\u00b7\u00b7</span>';
      characters += '<span class="hex-char is-missing">\u00b7</span>';
    }
  }
  const match = state.binaryMatch;
  const rowMatched =
    !!match &&
    rowOffset < match.offset + match.length &&
    rowOffset + HEX_ROW_BYTES > match.offset;
  return (
    '<div class="hex-row' +
    (rowMatched ? ' is-match-row' : '') +
    '"><span class="hex-offset">' +
    binaryFormatOffset(rowOffset, offsetDigits) +
    '</span><span class="hex-bytes">' +
    bytes +
    '</span><span class="hex-ascii">' +
    characters +
    '</span></div>'
  );
}

function binaryMetrics(bin, scroll) {
  const totalRows = Math.ceil(bin.fileSize / HEX_ROW_BYTES);
  const viewport = Math.max(1, scroll.clientHeight);
  const visibleRows = Math.max(1, Math.floor(viewport / HEX_ROW_HEIGHT));
  const maxStart = Math.max(0, totalRows - visibleRows);
  const startRow = Math.min(
    maxStart,
    Math.max(0, Math.floor(state.binaryTopOffset / HEX_ROW_BYTES))
  );
  const endRow = Math.min(totalRows, startRow + visibleRows);
  return {
    totalRows,
    visibleRows,
    maxStart,
    startRow,
    endRow,
    topByte: startRow * HEX_ROW_BYTES,
    endByte: endRow * HEX_ROW_BYTES,
  };
}

function setBinarySearchStatus(text, kind) {
  state.binarySearchStatus = { text: text || '', kind: kind || '' };
  const status = state.binaryDom && state.binaryDom.searchStatus;
  if (!status) return;
  status.textContent = text || '';
  status.classList.toggle('is-error', kind === 'error');
  status.classList.toggle('is-match', kind === 'match');
}

function binaryChunkCovers(bin, offset, span) {
  return (
    bin.length > 0 && offset >= bin.offset && offset + Math.max(1, span) <= bin.offset + bin.length
  );
}

function renderBinaryRows(d, bin, metrics, offsetDigits) {
  const start = metrics.startRow;
  const end = metrics.endRow;
  let html = '';
  for (let row = start; row < end; row++) {
    html += binaryRowHtml(bin, row, offsetDigits);
  }
  d.window.innerHTML = html;
  d.renderedStart = start;
  d.renderedEnd = end;
}

function scheduleBinaryChunk(offset, immediate, force) {
  const bin = state.binary;
  if (!bin || !bin.fileSize) return;
  if (state.binaryLoading && !force) return;
  const chunk = binaryWindowBytes();
  let start = Math.max(0, offset - Math.floor(chunk / 2));
  if (start + chunk > bin.fileSize) start = Math.max(0, bin.fileSize - chunk);
  start -= start % HEX_ROW_BYTES;
  const length = Math.min(chunk, bin.fileSize - start);
  if (length <= 0) return;
  if (!force && bin.length > 0 && start === bin.offset && length <= bin.length) return;

  const send = () => {
    if (state.binaryLoading && !force) return;
    const current = state.binary;
    if (!current) return;
    state.binaryLoading = true;
    const request = ++state.binaryRequest;
    native.send('hex-request', { request, offset: start, length });
    updateStats();
  };

  if (state.binaryTimer) {
    clearTimeout(state.binaryTimer);
    state.binaryTimer = null;
  }
  if (immediate) send();
  else state.binaryTimer = setTimeout(send, 120);
}

function updateBinaryView() {
  const d = state.binaryDom;
  const bin = state.binary;
  if (!d || !bin || !d.scroll.isConnected) return;
  if (bin.error) {
    renderBinaryPreview();
    return;
  }
  const metrics = binaryMetrics(bin, d.scroll);
  state.binaryTopOffset = metrics.topByte;
  if (dom.binaryOffsetInput && document.activeElement !== dom.binaryOffsetInput) {
    dom.binaryOffsetInput.value = String(metrics.topByte);
  }
  const span = Math.max(HEX_ROW_BYTES, metrics.endByte - metrics.topByte);
  const covered = binaryChunkCovers(bin, metrics.topByte, span);
  const chunkEnd = bin.offset + bin.length;
  const nearStart = bin.offset > 0 && metrics.topByte < bin.offset + HEX_PRELOAD_BYTES;
  const nearEnd = chunkEnd < bin.fileSize && metrics.endByte > chunkEnd - HEX_PRELOAD_BYTES;
  renderBinaryRows(d, bin, metrics, binaryOffsetDigits(bin));
  if (!covered || nearStart || nearEnd) {
    scheduleBinaryChunk(metrics.topByte, !covered);
  }
  updateStats();
}

function binaryScrollByRows(delta) {
  const d = state.binaryDom;
  const bin = state.binary;
  if (!d || !bin) return;
  if (dom.byteEditor && !dom.byteEditor.hidden) closeByteEditor();
  const totalRows = Math.ceil(bin.fileSize / HEX_ROW_BYTES);
  const visibleRows = Math.max(1, Math.floor(d.scroll.clientHeight / HEX_ROW_HEIGHT));
  const maxStart = Math.max(0, totalRows - visibleRows);
  const current = Math.floor(state.binaryTopOffset / HEX_ROW_BYTES);
  const next = Math.min(maxStart, Math.max(0, current + delta));
  if (next === current) return;
  state.binaryTopOffset = next * HEX_ROW_BYTES;
  updateBinaryView();
}

function binaryByteOffsetFromEvent(event) {
  const target =
    event.target instanceof Element ? event.target.closest('[data-byte-offset]') : null;
  if (!target) return null;
  const offset = Number(target.getAttribute('data-byte-offset'));
  return Number.isInteger(offset) ? offset : null;
}

function paintBinarySelection() {
  const d = state.binaryDom;
  if (!d) return;
  const range = binarySelectionRange();
  d.scroll.querySelectorAll('[data-byte-offset]').forEach((element) => {
    const offset = Number(element.getAttribute('data-byte-offset'));
    element.classList.toggle(
      'is-selected',
      !!range && offset >= range.start && offset < range.end
    );
  });
}

function setByteEditorHint(text, isError) {
  if (!dom.byteEditorHint) return;
  dom.byteEditorHint.textContent = text || '';
  dom.byteEditorHint.classList.toggle('is-error', !!isError);
}

function closeByteEditor() {
  if (dom.byteEditor) dom.byteEditor.hidden = true;
  state.binaryEdit = null;
  state.binaryEditPending = null;
  state.binarySelection = null;
  paintBinarySelection();
  if (dom.byteEditorApply) dom.byteEditorApply.disabled = false;
  setByteEditorHint('', false);
}

function openByteEditor(clientX, clientY) {
  const bin = state.binary;
  const selection = state.binarySelection;
  const range = binarySelectionRange();
  if (!bin || !selection || !range) return;
  if (range.start < bin.offset || range.end > bin.offset + bin.length) {
    showToast('Selected bytes are no longer loaded', 'error');
    closeByteEditor();
    return;
  }
  const bytes = bin.data.slice(range.start - bin.offset, range.end - bin.offset);
  if (!bytes.length) return;
  const view = selection.view === 'text' ? 'text' : 'hex';
  const digits = binaryOffsetDigits(bin);
  const hex = Array.from(bytes, (value) =>
    value.toString(16).padStart(2, '0')
  ).join(' ');
  const printable = Array.from(bytes).every((value) => value >= 0x20 && value <= 0x7e);

  if (dom.byteEditorTitle) {
    dom.byteEditorTitle.textContent =
      bytes.length === 1 ? 'Edit byte' : 'Edit ' + bytes.length + ' bytes';
  }
  if (dom.byteEditorCurrent) {
    dom.byteEditorCurrent.textContent =
      '0x' +
      binaryFormatOffset(range.start, digits) +
      ' – 0x' +
      binaryFormatOffset(range.end, digits) +
      ' · ' +
      bytes.length +
      (bytes.length === 1 ? ' byte' : ' bytes') +
      ' · ' +
      hex;
  }
  if (dom.byteEditorLabel) {
    dom.byteEditorLabel.textContent = view === 'text' ? 'Text (UTF-8)' : 'Hex bytes';
  }
  if (dom.byteEditorInput) {
    if (view === 'text') {
      dom.byteEditorInput.value = printable ? String.fromCharCode(...bytes) : '';
      dom.byteEditorInput.placeholder = 'Text or \\xNN escapes';
    } else {
      dom.byteEditorInput.value = hex;
      dom.byteEditorInput.placeholder = 'DE AD BE EF';
    }
  }
  state.binaryEdit = { offset: range.start, length: bytes.length, view };
  if (dom.byteEditorApply) dom.byteEditorApply.disabled = false;
  setByteEditorHint(
    bytes.length +
      (bytes.length === 1 ? ' byte' : ' bytes') +
      ' selected. Enter exactly ' +
      bytes.length +
      (bytes.length === 1 ? ' byte' : ' bytes') +
      (view === 'text'
        ? '. Use \\xNN for non-printable bytes.'
        : '. Spaces and 0x prefixes are ignored.'),
    false
  );
  if (dom.byteEditor) {
    dom.byteEditor.hidden = false;
    const box = dom.byteEditor.getBoundingClientRect();
    const inset =
      parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue('--mdv-top-inset')
      ) || 0;
    let left = (Number.isFinite(clientX) ? clientX : window.innerWidth / 2) + 12;
    let top = (Number.isFinite(clientY) ? clientY : window.innerHeight / 3) + 12;
    left = Math.min(Math.max(8, left), Math.max(8, window.innerWidth - box.width - 8));
    top = Math.min(Math.max(8 + inset, top), Math.max(8, window.innerHeight - box.height - 8));
    dom.byteEditor.style.left = Math.round(left) + 'px';
    dom.byteEditor.style.top = Math.round(top) + 'px';
  }
  if (dom.byteEditorInput) {
    dom.byteEditorInput.focus({ preventScroll: true });
    dom.byteEditorInput.select();
  }
}

function parseHexEditBytes(text) {
  const cleaned = String(text)
    .replace(/0x/gi, '')
    .replace(/[^0-9a-f]/gi, '');
  if (!cleaned) return { error: 'Enter at least one hex byte' };
  if (cleaned.length % 2) return { error: 'Enter an even number of hex digits' };
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let index = 0; index < cleaned.length; index += 2) {
    bytes[index / 2] = Number.parseInt(cleaned.slice(index, index + 2), 16);
  }
  return { bytes };
}

function parseTextEditBytes(text) {
  const encoder = new TextEncoder();
  const bytes = [];
  const value = String(text);
  for (let index = 0; index < value.length; ) {
    if (value[index] === '\\' && (value[index + 1] === 'x' || value[index + 1] === 'X')) {
      const pair = value.slice(index + 2, index + 4);
      if (/^[0-9a-f]{2}$/i.test(pair)) {
        bytes.push(Number.parseInt(pair, 16));
        index += 4;
        continue;
      }
    }
    const codePoint = value.codePointAt(index);
    const character = String.fromCodePoint(codePoint);
    for (const byte of encoder.encode(character)) bytes.push(byte);
    index += character.length;
  }
  return { bytes: new Uint8Array(bytes) };
}

function encodeBytesBase64(bytes) {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
}

function applyByteEdit() {
  const edit = state.binaryEdit;
  if (!edit || !dom.byteEditorInput) return;
  if (dom.byteEditorApply && dom.byteEditorApply.disabled) return;
  const parsed =
    edit.view === 'text'
      ? parseTextEditBytes(dom.byteEditorInput.value)
      : parseHexEditBytes(dom.byteEditorInput.value);
  if (parsed.error) {
    setByteEditorHint(parsed.error, true);
    return;
  }
  if (parsed.bytes.length !== edit.length) {
    setByteEditorHint(
      'Enter exactly ' +
        edit.length +
        (edit.length === 1 ? ' byte' : ' bytes') +
        ' (got ' +
        parsed.bytes.length +
        ').',
      true
    );
    return;
  }
  const request = ++state.binaryEditRequest;
  state.binaryRequest = request;
  state.binaryEditPending = request;
  if (dom.byteEditorApply) dom.byteEditorApply.disabled = true;
  setByteEditorHint('Applying…', false);
  native.send('binary-edit', {
    request,
    offset: edit.offset,
    data: encodeBytesBase64(parsed.bytes),
  });
}

function setupBinaryScroll(d) {
  const page = () => Math.max(1, Math.floor(d.scroll.clientHeight / HEX_ROW_HEIGHT) - 2);
  let wheelRemainder = 0;
  let wheelFrame = 0;
  d.scroll.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const unit =
        event.deltaMode === 1
          ? HEX_ROW_HEIGHT
          : event.deltaMode === 2
            ? Math.max(1, d.scroll.clientHeight)
            : 1;
      wheelRemainder += event.deltaY * unit;
      if (wheelFrame) return;
      wheelFrame = window.requestAnimationFrame(() => {
        wheelFrame = 0;
        const rows = Math.trunc(wheelRemainder / HEX_ROW_HEIGHT);
        if (!rows) return;
        wheelRemainder -= rows * HEX_ROW_HEIGHT;
        binaryScrollByRows(rows);
      });
    },
    { passive: false }
  );
  d.scroll.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      binaryScrollByRows(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      binaryScrollByRows(-1);
    } else if (event.key === 'PageDown' || event.key === ' ') {
      event.preventDefault();
      binaryScrollByRows(page());
    } else if (event.key === 'PageUp') {
      event.preventDefault();
      binaryScrollByRows(-page());
    } else if (event.key === 'Home') {
      event.preventDefault();
      revealBinaryOffset(0, true, 'start');
    } else if (event.key === 'End') {
      event.preventDefault();
      revealBinaryOffset(Math.max(0, state.binary.fileSize - 1), true, 'end');
    }
  });
  let selecting = false;
  let selectPointer = null;
  d.scroll.addEventListener('pointerdown', (event) => {
    d.scroll.focus({ preventScroll: true });
    if (event.button !== 0) return;
    const target =
      event.target instanceof Element ? event.target.closest('[data-byte-offset]') : null;
    if (!target) return;
    const offset = Number(target.getAttribute('data-byte-offset'));
    if (!Number.isInteger(offset)) return;
    event.preventDefault();
    closeByteEditor();
    state.binarySelection = {
      anchor: offset,
      head: offset,
      view: target.classList.contains('hex-char') ? 'text' : 'hex',
    };
    selecting = true;
    selectPointer = event.pointerId;
    d.scroll.classList.add('is-selecting');
    if (d.scroll.setPointerCapture) {
      try {
        d.scroll.setPointerCapture(event.pointerId);
      } catch (e) {}
    }
    paintBinarySelection();
  });
  d.scroll.addEventListener('pointermove', (event) => {
    if (!selecting || !state.binarySelection) return;
    const cell = document.elementFromPoint(event.clientX, event.clientY);
    const target = cell instanceof Element ? cell.closest('[data-byte-offset]') : null;
    if (!target) return;
    const offset = Number(target.getAttribute('data-byte-offset'));
    if (!Number.isInteger(offset) || offset === state.binarySelection.head) return;
    state.binarySelection.head = offset;
    paintBinarySelection();
  });
  const endSelection = (event) => {
    if (!selecting) return;
    selecting = false;
    d.scroll.classList.remove('is-selecting');
    if (selectPointer != null && d.scroll.releasePointerCapture) {
      try {
        d.scroll.releasePointerCapture(selectPointer);
      } catch (e) {}
    }
    selectPointer = null;
    if (event.type === 'pointerup') {
      const cell = document.elementFromPoint(event.clientX, event.clientY);
      const target = cell instanceof Element ? cell.closest('[data-byte-offset]') : null;
      if (target && state.binarySelection) {
        const offset = Number(target.getAttribute('data-byte-offset'));
        if (Number.isInteger(offset)) {
          state.binarySelection.head = offset;
          paintBinarySelection();
        }
      }
      openByteEditor(event.clientX, event.clientY);
    } else {
      closeByteEditor();
    }
  };
  d.scroll.addEventListener('pointerup', endSelection);
  d.scroll.addEventListener('pointercancel', endSelection);
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => updateBinaryView());
    observer.observe(d.scroll);
    state.binaryObserver = observer;
  }
}

function revealBinaryOffset(offset, immediate, align) {
  const d = state.binaryDom;
  const bin = state.binary;
  if (!d || !bin) return;
  if (dom.byteEditor && !dom.byteEditor.hidden) closeByteEditor();
  const totalRows = Math.ceil(bin.fileSize / HEX_ROW_BYTES);
  const visibleRows = Math.max(1, Math.floor(d.scroll.clientHeight / HEX_ROW_HEIGHT));
  const maxStart = Math.max(0, totalRows - visibleRows);
  const row = Math.floor(offset / HEX_ROW_BYTES);
  let target;
  if (align === 'end') target = row - visibleRows + 1;
  else if (align === 'start') target = row;
  else target = row - Math.floor(visibleRows / 3);
  target = Math.min(maxStart, Math.max(0, target));
  state.binaryTopOffset = target * HEX_ROW_BYTES;
  updateBinaryView();
  if (!binaryChunkCovers(bin, offset, HEX_ROW_BYTES)) {
    scheduleBinaryChunk(offset, immediate === true);
  }
}

function renderBinaryPreview() {
  if (dom.byteEditor && !dom.byteEditor.hidden) closeByteEditor();
  if (state.binaryObserver) {
    state.binaryObserver.disconnect();
    state.binaryObserver = null;
  }
  if (state.binaryTimer) {
    clearTimeout(state.binaryTimer);
    state.binaryTimer = null;
  }
  const bin = state.binary || binaryFromPayload({});
  const view = document.createElement('div');
  view.className = 'binary-view';
  view.setAttribute('role', 'region');
  view.setAttribute('aria-label', 'Binary file hex view');


  const searchbar = document.createElement('div');
  searchbar.className = 'binary-searchbar';
  const searchMode = document.createElement('select');
  searchMode.className = 'binary-search-mode';
  searchMode.setAttribute('aria-label', 'Search type');
  const textOption = document.createElement('option');
  textOption.value = 'text';
  textOption.textContent = 'Text';
  const hexOption = document.createElement('option');
  hexOption.value = 'hex';
  hexOption.textContent = 'Hex';
  searchMode.append(textOption, hexOption);
  searchMode.value = state.binarySearchMode === 'hex' ? 'hex' : 'text';
  searchMode.addEventListener('change', () => {
    state.binarySearchMode = searchMode.value === 'hex' ? 'hex' : 'text';
  });

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'binary-search-input';
  searchInput.placeholder = 'Find text or hex bytes\u2026';
  searchInput.spellcheck = false;
  searchInput.autocomplete = 'off';
  searchInput.setAttribute('aria-label', 'Search this file');
  searchInput.title = 'Text search is case-insensitive. Hex accepts 48 65 6c or 48656c.';
  searchInput.value = state.binarySearchQuery || '';
  searchInput.addEventListener('input', () => {
    state.binarySearchQuery = searchInput.value;
  });

  const findButton = document.createElement('button');
  findButton.type = 'button';
  findButton.className = 'binary-jump';
  findButton.textContent = 'Find';
  findButton.addEventListener('click', () => runBinarySearch(false));

  const nextButton = document.createElement('button');
  nextButton.type = 'button';
  nextButton.className = 'binary-jump';
  nextButton.textContent = 'Next';
  nextButton.addEventListener('click', () => runBinarySearch(true));

  const searchStatus = document.createElement('span');
  searchStatus.className = 'binary-search-status';
  const savedStatus = state.binarySearchStatus || { text: '', kind: '' };
  searchStatus.textContent = savedStatus.text;
  searchStatus.classList.toggle('is-error', savedStatus.kind === 'error');
  searchStatus.classList.toggle('is-match', savedStatus.kind === 'match');

  searchInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    runBinarySearch(false);
  });

  searchbar.append(searchMode, searchInput, findButton, nextButton, searchStatus);
  view.appendChild(searchbar);

  if (bin.error) {
    const error = document.createElement('div');
    error.className = 'binary-error';
    error.textContent = bin.error;
    view.appendChild(error);
    binaryViewHost().replaceChildren(view);
    state.binaryDom = null;
    return;
  }

  if (!bin.fileSize) {
    const empty = document.createElement('div');
    empty.className = 'binary-empty i18n-ui';
    empty.textContent = 'This file is empty.';
    view.appendChild(empty);
    binaryViewHost().replaceChildren(view);
    state.binaryDom = null;
    return;
  }

  const scroll = document.createElement('div');
  scroll.className = 'binary-scroll';
  scroll.tabIndex = 0;
  scroll.title = 'Scroll to move through the file. Arrow keys and Page Up/Down also work.';
  scroll.setAttribute('aria-label', 'Hex bytes; scroll to move through the file');
  const windowElement = document.createElement('div');
  windowElement.className = 'binary-window';
  scroll.appendChild(windowElement);
  view.appendChild(scroll);
  binaryViewHost().replaceChildren(view);

  state.binaryDom = {
    scroll,
    window: windowElement,
    searchInput,
    searchMode,
    searchStatus,
    renderedStart: -1,
    renderedEnd: -1,
  };
  setupBinaryScroll(state.binaryDom);
  window.requestAnimationFrame(() => {
    if (!state.binaryDom) return;
    updateBinaryView();
    if (state.binaryMatch) revealBinaryOffset(state.binaryMatch.offset, true);
  });
}

function runBinarySearch(fromNext) {
  const d = state.binaryDom;
  const bin = state.binary;
  if (!d || !bin) return;
  const query = d.searchInput.value.trim();
  const mode = d.searchMode.value === 'hex' ? 'hex' : 'text';
  if (!query) {
    setBinarySearchStatus('Enter something to search for', 'error');
    d.searchInput.focus();
    return;
  }
  let start = state.binaryTopOffset;
  if (fromNext && state.binaryMatch) {
    start = state.binaryMatch.offset + Math.max(1, state.binaryMatch.length);
  }
  if (start >= bin.fileSize) start = 0;
  state.binarySearch = { query, mode, start, wrapped: false };
  const request = ++state.binarySearchRequest;
  setBinarySearchStatus('Searching\u2026', '');
  window.setTimeout(() => {
    native.send('hex-search', { request, query, mode, start });
  }, 0);
}

function resolvePreviewFragments(text) {
  // The preview is written into an iframe whose URL is the app page, while a
  // <base> points relative assets at the document folder. Resolve `#anchor`
  // links explicitly so they stay in the preview document and can scroll.
  const docUrl = escapeHtml(window.location.href.split('#')[0]);
  return text.replace(/<a\b[^>]*>/gi, (tag) =>
    tag.replace(
      /href\s*=\s*(["'])#([^"']*)\1/i,
      (match, quote, fragment) => 'href=' + quote + docUrl + '#' + fragment + quote
    )
  );
}

function htmlPreviewDocument(source, base) {
  const text = resolvePreviewFragments(String(source == null ? '' : source));
  const hasBase = /<base[\s>]/i.test(text);
  const baseTag =
    !hasBase && base
      ? '<base href="' + escapeHtml(base) + '">'
      : '';
  let html;
  if (/<html[\s>]/i.test(text)) {
    if (/<head[\s>]/i.test(text)) {
      html = text.replace(/<head([^>]*)>/i, '<head$1>' + baseTag);
    } else {
      html = text.replace(/<html([^>]*)>/i, '<html$1><head>' + baseTag + '</head>');
    }
  } else {
    html =
      '<!doctype html><html><head><meta charset="utf-8">' +
      baseTag +
      '</head><body>' +
      text +
      '</body></html>';
  }
  return injectPreviewExtras(html);
}

function renderHtmlPreview(source) {
  const sandbox = state.runScripts ? 'allow-scripts' : 'allow-same-origin';
  let frame = dom.preview.querySelector('iframe.html-preview');
  if (frame && frame.getAttribute('sandbox') !== sandbox) {
    frame.remove();
    frame = null;
  }
  if (!frame) {
    dom.preview.replaceChildren();
    frame = document.createElement('iframe');
    frame.className = 'html-preview';
    frame.setAttribute('sandbox', sandbox);
    frame.setAttribute('title', 'HTML preview');
    dom.preview.appendChild(frame);
  }
  const base = state.baseHref || state.cwdHref || document.baseURI;
  const html = htmlPreviewDocument(source, base);

  if (state.runScripts) {
    // An opaque-origin frame cannot be reached from the parent; srcdoc is the
    // only way to load it (and the only mode that enables scripts).
    frame.srcdoc = html;
    return;
  }

  let scrollTop = 0;
  try {
    scrollTop = frame.contentWindow ? frame.contentWindow.scrollY : 0;
  } catch (e) {}
  try {
    const doc = frame.contentDocument;
    if (!doc) throw new Error('No preview document');
    doc.open();
    doc.write(html);
    doc.close();
    setTimeout(() => {
      try {
        frame.contentWindow.scrollTo(0, scrollTop);
      } catch (e) {}
    }, 0);
  } catch (e) {
    // WebKitGTK can refuse document.write() in some sandbox setups.
    frame.srcdoc = html;
  }
}

/* ------------------------------------------------------------------ *
 * Markdown source -> preview position mapping
 * ------------------------------------------------------------------ */
let markdownRenderConfig = null;

function countRawNewlines(text, end) {
  let count = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function annotateTokenSourceLines(tokens, parentRaw, baseLine) {
  let cursor = 0;
  let scanned = 0;
  let lineAtScan = baseLine;
  for (const token of tokens || []) {
    const raw = token.raw || '';
    let index = raw ? parentRaw.indexOf(raw, cursor) : cursor;
    if (index < 0 && raw) index = parentRaw.indexOf(raw);
    if (index < 0) index = cursor;
    index = Math.max(0, index);
    if (index >= scanned) {
      lineAtScan += countRawNewlines(parentRaw.slice(scanned, index), index - scanned);
    } else {
      lineAtScan = baseLine + countRawNewlines(parentRaw, index);
    }
    scanned = index;
    const startLine = lineAtScan;
    const content = raw.replace(/\r?\n+$/, '');
    token.sourceLine = startLine;
    token.sourceEndLine = startLine + countRawNewlines(content, content.length);
    if (token.tokens) annotateTokenSourceLines(token.tokens, raw, startLine);
    if (token.items) annotateTokenSourceLines(token.items, raw, startLine);
    cursor = index + raw.length;
  }
}

function sourceLineAttrs(token) {
  if (!token || token.sourceLine == null) return '';
  const start = token.sourceLine;
  const end = token.sourceEndLine == null ? start : token.sourceEndLine;
  return ` data-source-line="${start}" data-source-end-line="${end}"`;
}

function injectSourceLineAttrs(html, token) {
  if (!token || token.sourceLine == null) return html;
  return String(html).replace(
    /^(\s*<[A-Za-z][A-Za-z0-9-]*)(?=[\s>\/])/,
    (match, tag) => tag + sourceLineAttrs(token)
  );
}

function getMarkdownRenderConfig() {
  if (markdownRenderConfig) return markdownRenderConfig;
  const renderer = new window.marked.Renderer();
  const renderers = {
    heading(token) {
      const parser = this.parser;
      const inline = parser.parseInline(token.tokens);
      const html = parser.renderer.heading(inline, token.depth, '');
      return injectSourceLineAttrs(html, token);
    },
    paragraph(token) {
      const parser = this.parser;
      const html = parser.renderer.paragraph(parser.parseInline(token.tokens));
      return injectSourceLineAttrs(html, token);
    },
    blockquote(token) {
      const parser = this.parser;
      const html = parser.renderer.blockquote(parser.parse(token.tokens));
      return injectSourceLineAttrs(html, token);
    },
    code(token) {
      const parser = this.parser;
      const html = parser.renderer.code(token.text, token.lang, !!token.escaped);
      return injectSourceLineAttrs(html, token);
    },
    html(token) {
      const parser = this.parser;
      const html = parser.renderer.html(token.text, token.block);
      return injectSourceLineAttrs(html, token);
    },
    hr(token) {
      const parser = this.parser;
      return injectSourceLineAttrs(parser.renderer.hr(), token);
    },
    table(token) {
      const parser = this.parser;
      const defaultRenderer = parser.renderer;
      let headerCells = '';
      for (let index = 0; index < token.header.length; index++) {
        headerCells += defaultRenderer.tablecell(
          parser.parseInline(token.header[index].tokens),
          { header: true, align: token.align[index] }
        );
      }
      const header = injectSourceLineAttrs(defaultRenderer.tablerow(headerCells), token);
      let body = '';
      for (let rowIndex = 0; rowIndex < token.rows.length; rowIndex++) {
        const row = token.rows[rowIndex];
        let cells = '';
        for (let index = 0; index < row.length; index++) {
          cells += defaultRenderer.tablecell(
            parser.parseInline(row[index].tokens),
            { header: false, align: token.align[index] }
          );
        }
        const rowToken = {
          sourceLine: token.sourceLine == null ? null : token.sourceLine + 2 + rowIndex,
          sourceEndLine: token.sourceLine == null ? null : token.sourceLine + 2 + rowIndex,
        };
        body += injectSourceLineAttrs(defaultRenderer.tablerow(cells), rowToken);
      }
      const html = defaultRenderer.table(header, body);
      return injectSourceLineAttrs(html, token);
    },
    list(token) {
      const parser = this.parser;
      const ordered = token.ordered;
      const start = token.start;
      const loose = token.loose;
      let body = '';
      for (const item of token.items) {
        let itemBody = '';
        if (item.task) {
          const checkbox = parser.renderer.checkbox(!!item.checked);
          if (loose) {
            if (
              item.tokens.length > 0 &&
              item.tokens[0].type === 'paragraph'
            ) {
              item.tokens[0].text = checkbox + ' ' + item.tokens[0].text;
              if (
                item.tokens[0].tokens &&
                item.tokens[0].tokens.length > 0 &&
                item.tokens[0].tokens[0].type === 'text'
              ) {
                item.tokens[0].tokens[0].text = checkbox + ' ' + item.tokens[0].tokens[0].text;
              }
            } else {
              item.tokens.unshift({ type: 'text', text: checkbox + ' ' });
            }
          } else {
            itemBody += checkbox + ' ';
          }
        }
        itemBody += parser.parse(item.tokens, loose);
        body += `<li${sourceLineAttrs(item)}>${itemBody}</li>\n`;
      }
      const tag = ordered ? 'ol' : 'ul';
      const startAttr = ordered && start !== 1 ? ` start="${start}"` : '';
      return `<${tag}${startAttr}${sourceLineAttrs(token)}>\n${body}</${tag}>\n`;
    },
  };
  markdownRenderConfig = { renderer, extensions: { renderers } };
  return markdownRenderConfig;
}

function renderMarkdownWithSources(text, lineOffset) {
  const marked = window.marked;
  const tokens = marked.lexer(text);
  annotateTokenSourceLines(tokens, text, lineOffset || 0);
  const config = getMarkdownRenderConfig();
  return marked.parser(
    tokens,
    Object.assign({}, marked.defaults, {
      renderer: config.renderer,
      extensions: config.extensions,
    })
  );
}

function previewBlockForSourceLine(line) {
  if (!dom.preview) return null;
  let best = null;
  for (const el of Array.from(dom.preview.children)) {
    if (el.classList.contains('syntax-issues')) continue;
    const start = Number(el.getAttribute('data-source-line'));
    if (!Number.isFinite(start)) continue;
    const endRaw = Number(el.getAttribute('data-source-end-line'));
    const end = Number.isFinite(endRaw) && endRaw >= start ? endRaw : start;
    if (line < start || line > end) continue;
    const span = end - start;
    if (!best || span < best.span) best = { el, start, end, span };
  }
  return best;
}

// Fast incremental path for single-line edits: replace only the affected
// top-level preview block. Whole-document work is deferred until the user
// pauses, keeping the input path short even in large documents.
function tryPatchPreviewBlock(change) {
  if (!editor || !dom.preview || state.kind !== 'markdown') return false;
  if (!window.marked || !window.DOMPurify || !purifyHooksInstalled) return false;
  if (!change || change.origin === 'setValue') return false;
  if (change.from.line !== change.to.line) return false;
  if (change.text.length !== 1) return false;
  const inserted = change.text[0] || '';
  const removed = (change.removed || []).join('');
  if (inserted.includes('\n') || removed.includes('\n')) return false;
  const line = change.from.line;
  const block = previewBlockForSourceLine(line);
  if (!block || !block.el.parentNode) return false;
  if (/^ {0,3}(`{3,}|~{3,})/.test(editor.getLine(line) || '')) return false;
  let blockSource = '';
  for (let index = block.start; index <= block.end; index++) {
    blockSource += editor.getLine(index) || '';
    if (index < block.end) blockSource += '\n';
  }
  if (/\$|\\\(|\\\[/.test(blockSource)) return false;
  let html;
  try {
    html = renderMarkdownWithSources(blockSource, block.start);
  } catch (e) {
    return false;
  }
  let clean;
  allowPreviewStyles = true;
  try {
    clean = window.DOMPurify.sanitize(html, SANITIZE_CONFIG);
  } catch (e) {
    return false;
  } finally {
    allowPreviewStyles = false;
  }
  const template = document.createElement('template');
  template.innerHTML = clean;
  const previousTop = dom.previewPane.scrollTop;
  const parent = block.el.parentNode;
  const next = block.el.nextSibling;
  const fragment = template.content;
  const lastNode = fragment.lastChild;
  const addsTrailingNewline =
    lastNode && lastNode.nodeType === 3 && /\n$/.test(lastNode.data);
  const marker = document.createComment('mdv-live');
  parent.replaceChild(marker, block.el);
  if (
    addsTrailingNewline &&
    next &&
    next.parentNode === parent &&
    next.nodeType === 3 &&
    /^\n$/.test(next.data)
  ) {
    next.remove();
  }
  parent.insertBefore(fragment, marker);
  marker.remove();
  dom.previewPane.scrollTop = previousTop;
  invalidatePreviewSourceAnchors();
  return true;
}

async function renderPreview(force, options) {
  const pendingLoad = state.pendingDocLoad;
  if (!state.hasDoc) return;
  if (state.image) {
    renderImagePreview();
    finishPendingImageLoad(pendingLoad);
    return;
  }
  if (state.mode === 'edit' && !force) return;
  if (isReaderKind(state.kind)) {
    renderReaderDocument();
    return;
  }

  const token = ++state.renderToken;
  const opts = options || {};
  const live = opts.live === true && state.kind === 'markdown';
  cancelPreviewFinalize();
  const source = editor.getValue();

  if (state.kind === 'binary') {
    renderBinaryPreview();
    finishPendingDocumentLoad();
    return;
  }

  if (state.kind === 'html') {
    renderHtmlPreview(source);
    finishPendingDocumentLoad();
    return;
  }

  if (state.kind === 'csv') {
    renderCsvPreview(source);
    finishPendingDocumentLoad();
    return;
  }

  if (state.kind === 'todo') {
    renderTodoPreview(source);
    finishPendingDocumentLoad();
    return;
  }

  if (state.kind === 'dot') {
    await renderDotPreview(source, token);
    finishPendingDocumentLoad();
    return;
  }

  let math;
  if (!window.marked || !window.DOMPurify || !purifyHooksInstalled) {
    try {
      await ensureMarkdownLibs();
    } catch (e) {
      showToast('Markdown renderer could not be loaded', 'error');
      completePendingDocumentLoad(pendingLoad);
      return;
    }
    if (token !== state.renderToken) return;
  }

  const taskSource = taskSourceForEditor(source);
  state.taskMap = live
    ? []
    : buildTaskMap(taskSource.source, taskSource.offset);
  const extracted = extractMath(taskSource.source);
  math = extracted.chunks;

  let html;
  try {
    html = renderMarkdownWithSources(extracted.text, taskSource.offset);
  } catch (e) {
    html = '<p class="math-error i18n-ui">Could not parse this document: ' + escapeHtml(e.message) + '</p>';
  }
  allowPreviewStyles = true;
  try {
    html = window.DOMPurify.sanitize(html, SANITIZE_CONFIG);
  } finally {
    allowPreviewStyles = false;
  }

  if (token !== state.renderToken) return;

  const resetScroll = state.resetScroll;
  const previousTop = dom.previewPane.scrollTop;
  dom.preview.innerHTML = html;
  if (live) {
    invalidatePreviewSourceAnchors();
    if (resetScroll) {
      dom.previewPane.scrollTop = 0;
      state.resetScroll = false;
      state.pendingPreviewScroll = null;
    } else if (state.pendingPreviewScroll != null) {
      dom.previewPane.scrollTop = state.pendingPreviewScroll;
      state.pendingPreviewScroll = null;
    } else {
      dom.previewPane.scrollTop = previousTop;
    }
    pendingPreviewFinalize = {
      token,
      source,
      math,
      taskSource,
      resetScroll,
    };
    schedulePreviewFinalize();
    completePendingDocumentLoad(pendingLoad);
    return;
  }

  const diagnostics = updateMarkdownDiagnostics(source);
  if (diagnostics.length) {
    dom.preview.insertBefore(buildSyntaxIssuesPanel(diagnostics), dom.preview.firstChild);
  }
  invalidatePreviewSourceAnchors();
  enhancePreview();
  if (state.kind === 'markdown') {
    updateWorkspaceDocumentToc(markdownTocFromPreview());
  }

  if (resetScroll) {
    dom.previewPane.scrollTop = 0;
    state.resetScroll = false;
    state.pendingPreviewScroll = null;
  } else if (state.pendingPreviewScroll != null) {
    dom.previewPane.scrollTop = state.pendingPreviewScroll;
    state.pendingPreviewScroll = null;
  } else {
    dom.previewPane.scrollTop = previousTop;
  }
  if (state.pendingPreviewHeading) {
    const heading = state.pendingPreviewHeading;
    if (scrollPreviewToHeading(heading)) state.pendingPreviewHeading = null;
  }
  if (!resetScroll && state.mode === 'split' && editor && editor.hasFocus()) {
    syncFromEditor(true);
  }

  await Promise.all([
    renderMath(math, token),
    renderMermaidBlocks(token),
  ]);
  if (token !== state.renderToken) return;

  decorateCodeBlocks();
  highlightCode(token);
  invalidatePreviewSourceAnchors();
  applyFootnoteMarkers();
  if (!resetScroll && state.mode === 'split' && editor && editor.hasFocus()) {
    syncFromEditor(true);
  }
  if (state.previewSearch && state.previewSearch.open) {
    refreshPreviewSearch(true);
  }
  completePendingDocumentLoad(pendingLoad);
}

/* ------------------------------------------------------------------ *
 * Footnotes and voice notes
 * ------------------------------------------------------------------ */
function currentFootnoteKey() {
  return state.hasDoc ? state.docPath || state.draftPath || null : null;
}

function footnoteId(prefix) {
  return (
    prefix +
    '-' +
    Date.now().toString(36) +
    '-' +
    Math.random().toString(36).slice(2, 8)
  );
}

function footnoteById(id) {
  return state.footnotes.find((footnote) => String(footnote.id) === String(id)) || null;
}

function formatFootnoteDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(Number(milliseconds) || 0) / 1000);
  return Math.floor(totalSeconds / 60) + ':' + String(Math.floor(totalSeconds % 60)).padStart(2, '0');
}

function sortedFootnotes() {
  return state.footnotes.slice().sort((left, right) => {
    const leftStart =
      Number.isFinite(Number(left.start)) && Number(left.start) >= 0
        ? Number(left.start)
        : Infinity;
    const rightStart =
      Number.isFinite(Number(right.start)) && Number(right.start) >= 0
        ? Number(right.start)
        : Infinity;
    if (leftStart !== rightStart) return leftStart - rightStart;
    return (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0);
  });
}

function editorOffsetAt(position) {
  if (!editor || !position) return 0;
  let offset = 0;
  for (let line = 0; line < position.line; line++) {
    offset += editor.getLine(line).length + 1;
  }
  return offset + position.ch;
}

function previewFootnoteSelection() {
  const selection = window.getSelection ? window.getSelection() : null;
  if (
    selection &&
    !selection.isCollapsed &&
    selection.rangeCount &&
    dom.preview &&
    dom.preview.contains(selection.getRangeAt(0).commonAncestorContainer)
  ) {
    const raw = String(selection.toString() || '');
    const quote = raw.trim();
    if (quote) return { quote, raw, start: -1, end: -1, source: 'preview' };
  }
  return null;
}

function editorFootnoteSelection() {
  if (editor && editor.somethingSelected()) {
    const raw = editor.getSelection();
    const quote = raw.trim();
    if (quote) {
      const lead = raw.length - raw.replace(/^\s+/, '').length;
      const from = editor.getCursor('from');
      const start = editorOffsetAt(from) + lead;
      return { quote, raw, start, end: start + quote.length, source: 'editor' };
    }
  }
  return null;
}

function codeFootnoteSelection() {
  if (
    isCodeViewKind(state.kind) &&
    dom.codeInput &&
    dom.codeInput.selectionStart !== dom.codeInput.selectionEnd
  ) {
    const raw = dom.codeInput.value.slice(dom.codeInput.selectionStart, dom.codeInput.selectionEnd);
    const quote = raw.trim();
    if (quote) {
      const lead = raw.length - raw.replace(/^\s+/, '').length;
      const start = dom.codeInput.selectionStart + lead;
      return { quote, raw, start, end: start + quote.length, source: 'editor' };
    }
  }
  return null;
}

function readFootnoteSelection(surface) {
  if (surface === 'preview') return previewFootnoteSelection();
  if (surface === 'editor') return editorFootnoteSelection();
  if (surface === 'code') return codeFootnoteSelection();
  return (
    previewFootnoteSelection() ||
    editorFootnoteSelection() ||
    codeFootnoteSelection()
  );
}

function commonPrefixLength(left, right) {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (index < max && left.charAt(index) === right.charAt(index)) index++;
  return index;
}

function commonSuffixLength(left, right) {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (
    index < max &&
    left.charAt(left.length - 1 - index) === right.charAt(right.length - 1 - index)
  ) {
    index++;
  }
  return index;
}

function countQuoteOccurrencesBefore(text, quote, position) {
  let count = 0;
  let from = 0;
  while (quote && from <= position) {
    const found = text.indexOf(quote, from);
    if (found < 0 || found >= position) break;
    count++;
    from = found + Math.max(1, quote.length);
  }
  return count;
}

// Mirrors text-viewer's anchored occurrence search. Exact source offsets win,
// otherwise identical quotes are disambiguated by surrounding context and the
// relative position in the document.
function locateFootnoteQuote(text, quote, hints) {
  const options = hints || {};
  if (!quote) return { start: -1, occurrence: 0 };
  const preferred = Number(options.preferredStart);
  if (
    Number.isFinite(preferred) &&
    preferred >= 0 &&
    text.slice(preferred, preferred + quote.length) === quote
  ) {
    return {
      start: preferred,
      occurrence: countQuoteOccurrencesBefore(text, quote, preferred),
    };
  }
  const matches = [];
  let from = 0;
  while (matches.length < 2000) {
    const found = text.indexOf(quote, from);
    if (found < 0) break;
    matches.push(found);
    from = found + Math.max(1, quote.length);
  }
  if (!matches.length) return { start: -1, occurrence: 0 };
  let chosen = Math.max(0, Number(options.occurrence) || 0);
  if (chosen >= matches.length) chosen = matches.length - 1;
  const before = String(options.anchorBefore == null ? '' : options.anchorBefore);
  const after = String(options.anchorAfter == null ? '' : options.anchorAfter);
  const ratio = Number(options.anchorRatio) || 0;
  if (matches.length > 1 && (before || after || ratio > 0)) {
    let best = matches[chosen];
    let bestScore = -Infinity;
    for (let index = 0; index < matches.length; index++) {
      const position = matches[index];
      let score = index === chosen ? 3 : 0;
      if (before) {
        const takeBefore = Math.min(before.length, position);
        if (takeBefore > 0) {
          const actualBefore = text.slice(position - takeBefore, position);
          score +=
            (70 * commonSuffixLength(actualBefore, before)) / before.length;
        }
      }
      if (after) {
        const startAfter = position + quote.length;
        const takeAfter = Math.min(after.length, text.length - startAfter);
        if (takeAfter > 0) {
          const actualAfter = text.slice(startAfter, startAfter + takeAfter);
          score +=
            (70 * commonPrefixLength(actualAfter, after)) / after.length;
        }
      }
      if (ratio > 0 && text.length > 0) {
        const expected = ratio * text.length;
        const distance = Math.abs(position - expected) / text.length;
        score += 25 * Math.max(0, 1 - Math.min(1, distance / 0.25));
      }
      if (score > bestScore) {
        bestScore = score;
        best = position;
      }
    }
    const bestIndex = matches.indexOf(best);
    if (bestIndex >= 0) chosen = bestIndex;
  }
  return { start: matches[chosen], occurrence: chosen };
}

function footnoteAnchorFor(quote, hints) {
  const options = hints || {};
  const text = currentText();
  const found = locateFootnoteQuote(text, quote, options);
  if (found.start < 0) {
    return {
      start: -1,
      end: -1,
      occurrence: Math.max(0, Number(options.occurrence) || 0),
      anchorBefore: String(options.anchorBefore == null ? '' : options.anchorBefore),
      anchorAfter: String(options.anchorAfter == null ? '' : options.anchorAfter),
      anchorRatio: Number(options.anchorRatio) || 0,
    };
  }
  const end = found.start + quote.length;
  return {
    start: found.start,
    end,
    occurrence: found.occurrence,
    anchorBefore: text.slice(Math.max(0, found.start - 48), found.start),
    anchorAfter: text.slice(end, end + 48),
    anchorRatio: text.length ? found.start / text.length : 0,
  };
}

function footnotesForStorage() {
  return state.footnotes.map((footnote) => {
    const copy = Object.assign({}, footnote);
    copy.audios = (footnote.audios || []).map((audio) => {
      const stored = Object.assign({}, audio);
      delete stored.data;
      return stored;
    });
    return copy;
  });
}

function persistFootnotes() {
  const key = currentFootnoteKey();
  if (!key) return Promise.reject(new Error('Save the document before adding footnotes'));
  return nativeRequest('footnotes-save', {
    key,
    name: state.docName || '',
    path: state.docPath || state.draftPath || '',
    footnotes: footnotesForStorage(),
  });
}

function loadFootnotesForCurrentDocument(force) {
  const key = currentFootnoteKey();
  closeFootnotePopup();
  if (!key) {
    state.footnoteKey = null;
    state.footnoteLoadedFor = null;
    state.footnotes = [];
    renderFootnotesPanel();
    applyFootnoteMarkers();
    return;
  }
  if (!force && state.footnoteKey === key && state.footnoteLoadedFor === key) {
    renderFootnotesPanel();
    applyFootnoteMarkers();
    return;
  }
  const sequence = (state.footnoteLoadSequence = (state.footnoteLoadSequence || 0) + 1);
  state.footnoteKey = key;
  state.footnoteLoadedFor = null;
  state.footnotes = [];
  renderFootnotesPanel();
  applyFootnoteMarkers();
  nativeRequest('footnotes-load', { key })
    .then((result) => {
      if (sequence !== state.footnoteLoadSequence || currentFootnoteKey() !== key) return;
      state.footnotes = Array.isArray(result.footnotes) ? result.footnotes : [];
      state.footnoteLoadedFor = key;
      renderFootnotesPanel();
      applyFootnoteMarkers();
    })
    .catch((error) => {
      if (sequence !== state.footnoteLoadSequence || currentFootnoteKey() !== key) return;
      state.footnoteLoadedFor = key;
      showToast('Could not load footnotes: ' + error.message, 'error');
    });
}

function updateFootnotesStatusButton() {
  if (!dom.footnotesBtn) return;
  const available = !!currentFootnoteKey() && !isReaderKind(state.kind);
  dom.footnotesBtn.hidden = !available;
  const count = state.footnotes.length;
  if (dom.footnotesCount) {
    dom.footnotesCount.hidden = count === 0;
    dom.footnotesCount.textContent = String(count);
  }
  dom.footnotesBtn.setAttribute('aria-pressed', String(!!state.footnotePanelOpen));
  dom.footnotesBtn.classList.toggle('is-active', !!state.footnotePanelOpen);
}

function renderFootnotesPanel() {
  updateFootnotesStatusButton();
  if (!dom.footnotesPanel) return;
  const available = !!currentFootnoteKey() && !isReaderKind(state.kind);
  dom.footnotesPanel.hidden = !state.footnotePanelOpen || !available;
  if (dom.footnotesAdd) dom.footnotesAdd.disabled = !available;
  if (dom.footnotesImport) dom.footnotesImport.disabled = !available;
  if (dom.footnotesExport) dom.footnotesExport.disabled = !available || state.footnotes.length === 0;
  if (dom.footnotesCountLabel) {
    dom.footnotesCountLabel.textContent =
      state.footnotes.length === 1 ? '1 note' : state.footnotes.length + ' notes';
  }
  if (!dom.footnotesList) return;
  dom.footnotesList.textContent = '';
  if (!available) {
    const empty = document.createElement('p');
    empty.className = 'footnotes-empty';
    empty.textContent = 'Open a document to see its footnotes.';
    dom.footnotesList.appendChild(empty);
    return;
  }
  if (!state.footnotes.length) {
    const empty = document.createElement('p');
    empty.className = 'footnotes-empty';
    empty.textContent = 'No footnotes yet. Select text, then right-click and choose “Add footnote”.';
    dom.footnotesList.appendChild(empty);
    return;
  }
  sortedFootnotes().forEach((footnote, index) => {
    const item = document.createElement('div');
    item.className = 'footnote-item';
    item.dataset.footnoteId = String(footnote.id);
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    item.title = 'Edit footnote';
    if (footnote.quote) {
      const quote = document.createElement('div');
      quote.className = 'footnote-item-quote';
      quote.textContent = '“' + footnote.quote + '”';
      item.appendChild(quote);
    }
    const body = document.createElement('div');
    const text = String(footnote.comment || '').trim();
    body.className = 'footnote-item-text' + (text ? '' : ' is-empty');
    body.textContent = text || 'Voice note';
    item.appendChild(body);
    const meta = document.createElement('div');
    meta.className = 'footnote-item-meta';
    const number = document.createElement('span');
    number.textContent = '#' + (index + 1);
    meta.appendChild(number);
    if (footnote.updatedAt || footnote.createdAt) {
      const date = document.createElement('span');
      date.textContent = new Date(
        Number(footnote.updatedAt || footnote.createdAt)
      ).toLocaleString();
      meta.appendChild(date);
    }
    const audios = Array.isArray(footnote.audios) ? footnote.audios : [];
    if (audios.length) {
      const audio = document.createElement('span');
      audio.className = 'footnote-item-audio';
      const total = audios.reduce(
        (sum, entry) => sum + (Number(entry.duration) || 0),
        0
      );
      audio.textContent =
        '♪ ' + audios.length + ' · ' + formatFootnoteDuration(total);
      meta.appendChild(audio);
    }
    item.appendChild(meta);
    const open = () => openFootnoteEditor(footnote);
    item.addEventListener('click', open);
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    dom.footnotesList.appendChild(item);
  });
}

function setFootnotesPanelOpen(open) {
  state.footnotePanelOpen = !!open;
  if (state.footnotePanelOpen && state.codePanelOpen) {
    state.codePanelOpen = false;
    codeNavSyncUI();
  }
  if (state.footnotePanelOpen && currentFootnoteKey() && state.footnoteLoadedFor !== currentFootnoteKey()) {
    loadFootnotesForCurrentDocument(false);
  }
  renderFootnotesPanel();
}

const FOOTNOTE_SKIP_SELECTOR =
  'script, style, textarea, noscript, svg, .katex, .mermaid, pre, code, ' +
  '.footnote-highlight, .footnote-marker, .footnote-popup';

function collectFootnoteTextNodes(root) {
  const nodes = [];
  if (!root) return nodes;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(FOOTNOTE_SKIP_SELECTOR)) {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue && node.nodeValue.length
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT;
    },
  });
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

function footnoteFullText(nodes) {
  let text = '';
  const starts = [];
  for (const node of nodes) {
    starts.push(text.length);
    text += node.nodeValue;
  }
  return { text, starts };
}

function clearFootnoteMarkers() {
  const root = dom.preview;
  if (!root) return;
  root.querySelectorAll('.footnote-marker').forEach((marker) => marker.remove());
  root.querySelectorAll('.footnote-highlight').forEach((span) => {
    if (!span.parentNode) return;
    span.parentNode.replaceChild(document.createTextNode(span.textContent || ''), span);
  });
  try {
    root.normalize();
  } catch (error) {
    // Ignore DOM normalization failures.
  }
  closeFootnotePopup();
}

function applyFootnoteMarkers() {
  const root = dom.preview;
  if (!root) return;
  clearFootnoteMarkers();
  if (!state.hasDoc || !state.footnotes.length) return;
  if (state.kind !== 'markdown' && state.kind !== 'html') return;
  const footnotes = sortedFootnotes();
  for (let index = 0; index < footnotes.length; index++) {
    const footnote = footnotes[index];
    const quote = String(footnote.quote || '');
    if (!quote) continue;
    const nodes = collectFootnoteTextNodes(root);
    if (!nodes.length) break;
    const full = footnoteFullText(nodes);
    const found = locateFootnoteQuote(full.text, quote, {
      occurrence: footnote.occurrence,
      anchorBefore: footnote.anchorBefore,
      anchorAfter: footnote.anchorAfter,
      anchorRatio: footnote.anchorRatio,
    });
    if (found.start < 0) continue;
    const end = found.start + quote.length;
    const affected = [];
    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
      const nodeStart = full.starts[nodeIndex];
      const nodeEnd = nodeStart + nodes[nodeIndex].nodeValue.length;
      const sliceStart = Math.max(found.start, nodeStart);
      const sliceEnd = Math.min(end, nodeEnd);
      if (sliceStart < sliceEnd) {
        affected.push({
          node: nodes[nodeIndex],
          from: sliceStart - nodeStart,
          to: sliceEnd - nodeStart,
        });
      }
    }
    if (!affected.length) continue;
    const wrapped = [];
    for (let affectedIndex = affected.length - 1; affectedIndex >= 0; affectedIndex--) {
      const item = affected[affectedIndex];
      let textNode = item.node;
      if (!textNode.parentNode) continue;
      if (item.to < textNode.nodeValue.length) textNode.splitText(item.to);
      if (item.from > 0) textNode = textNode.splitText(item.from);
      const span = document.createElement('span');
      span.className = 'footnote-highlight';
      span.dataset.footnoteId = String(footnote.id);
      textNode.parentNode.insertBefore(span, textNode);
      span.appendChild(textNode);
      wrapped[affectedIndex] = span;
    }
    const last = wrapped[wrapped.length - 1];
    if (!last || !last.parentNode) continue;
    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className =
      'footnote-marker' +
      ((footnote.audios && footnote.audios.length) ? ' has-audio' : '');
    marker.dataset.footnoteId = String(footnote.id);
    marker.textContent = String(index + 1);
    marker.title = 'Footnote ' + (index + 1);
    marker.setAttribute('aria-label', 'Open footnote ' + (index + 1));
    last.parentNode.insertBefore(marker, last.nextSibling);
  }
}

function footnoteAudioCacheKey(audio) {
  return String(audio && (audio.file || audio.id) ? audio.file || audio.id : '');
}

async function footnoteAudioData(audio) {
  if (!audio) throw new Error('Missing audio');
  if (audio.data) {
    return { data: audio.data, mime: audio.mime || 'audio/mp4', file: audio.file || '' };
  }
  if (!audio.file) throw new Error('The recording has no file');
  const key = footnoteAudioCacheKey(audio);
  const cached = state.footnoteAudioCache.get(key);
  if (cached) return cached;
  const result = await nativeRequest('footnote-audio-load', { file: audio.file });
  const entry = {
    data: result.data,
    mime: result.mime || audio.mime || 'audio/mp4',
    file: audio.file,
  };
  state.footnoteAudioCache.set(key, entry);
  return entry;
}

function footnoteWaveformSvg(audio) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 28');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const raw = String((audio && audio.waveform) || '').split(',');
  let samples = [];
  for (const value of raw) {
    const parsed = parseFloat(value);
    if (!Number.isNaN(parsed)) samples.push(Math.max(0.08, Math.min(1, parsed / 100)));
  }
  if (samples.length < 4) {
    const seed = String((audio && (audio.id || audio.file)) || '7');
    let seedValue = 0;
    for (let index = 0; index < seed.length; index++) {
      seedValue = (seedValue * 31 + seed.charCodeAt(index)) | 0;
    }
    samples = [];
    for (let index = 0; index < 32; index++) {
      const phase = index * 0.55 + Math.abs(seedValue % 31);
      samples.push(0.28 + 0.44 * Math.abs(Math.sin(phase)));
    }
  }
  const bars = 32;
  for (let index = 0; index < bars; index++) {
    const samplePos =
      samples.length === 1
        ? 0
        : Math.floor((index * (samples.length - 1)) / (bars - 1));
    const height = Math.max(3, (samples[samplePos] || 0.2) * 24);
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', (index * (100 / bars) + 0.58).toFixed(2));
    rect.setAttribute('y', (14 - height / 2).toFixed(2));
    rect.setAttribute('width', '1.9');
    rect.setAttribute('height', height.toFixed(2));
    rect.setAttribute('rx', '0.9');
    rect.setAttribute('fill', 'currentColor');
    svg.appendChild(rect);
  }
  return svg;
}

function buildFootnoteAudioItem(audio, options) {
  const settings = options || {};
  const item = document.createElement('div');
  item.className = 'footnote-audio-item';
  const waveform = document.createElement('div');
  waveform.className = 'footnote-waveform';
  waveform.appendChild(footnoteWaveformSvg(audio));
  item.appendChild(waveform);
  const row = document.createElement('div');
  row.className = 'footnote-audio-row';
  const label = document.createElement('span');
  label.textContent =
    'Voice note · ' +
    formatFootnoteDuration(Number(audio.duration) || 0) +
    (audio.createdAt
      ? ' · ' + new Date(Number(audio.createdAt)).toLocaleString()
      : '');
  row.appendChild(label);
  const spacer = document.createElement('span');
  spacer.className = 'footnote-audio-spacer';
  row.appendChild(spacer);
  if (settings.removable) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'footnote-audio-remove';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => settings.onRemove && settings.onRemove());
    row.appendChild(remove);
  }
  item.appendChild(row);
  const player = document.createElement('audio');
  player.controls = true;
  player.preload = 'metadata';
  item.appendChild(player);
  footnoteAudioData(audio)
    .then((entry) => {
      player.src = 'data:' + (entry.mime || 'audio/mp4') + ';base64,' + entry.data;
    })
    .catch((error) => {
      const note = document.createElement('div');
      note.className = 'footnote-audio-empty';
      note.textContent = 'Could not load recording: ' + error.message;
      item.appendChild(note);
    });
  return item;
}

function closeFootnotePopup() {
  const popup = document.getElementById('footnote-popup');
  if (popup) popup.remove();
  state.footnotePopupId = null;
}

function openFootnotePopup(id, anchor) {
  closeFootnotePopup();
  const footnote = footnoteById(id);
  if (!footnote) return;
  state.footnotePopupId = String(footnote.id);
  const popup = document.createElement('div');
  popup.id = 'footnote-popup';
  popup.className = 'footnote-popup';
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', 'Footnote');
  if (footnote.quote) {
    const quote = document.createElement('div');
    quote.className = 'footnote-popup-quote';
    quote.textContent = '“' + footnote.quote + '”';
    popup.appendChild(quote);
  }
  const body = document.createElement('div');
  body.className = 'footnote-popup-text';
  const text = String(footnote.comment || '').trim();
  body.textContent = text || 'Voice note';
  popup.appendChild(body);
  const audios = Array.isArray(footnote.audios) ? footnote.audios : [];
  for (const audio of audios) {
    popup.appendChild(buildFootnoteAudioItem(audio, {}));
  }
  const footer = document.createElement('div');
  footer.className = 'footnote-popup-footer';
  const date = document.createElement('span');
  date.textContent =
    footnote.updatedAt || footnote.createdAt
      ? new Date(Number(footnote.updatedAt || footnote.createdAt)).toLocaleString()
      : '';
  footer.appendChild(date);
  const spacer = document.createElement('span');
  spacer.className = 'footnote-popup-spacer';
  footer.appendChild(spacer);
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'footnote-popup-edit';
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => {
    closeFootnotePopup();
    openFootnoteEditor(footnote);
  });
  footer.appendChild(edit);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'footnote-popup-close';
  close.textContent = 'Close';
  close.addEventListener('click', closeFootnotePopup);
  footer.appendChild(close);
  popup.appendChild(footer);
  document.body.appendChild(popup);
  if (anchor && anchor.getBoundingClientRect) {
    const rect = anchor.getBoundingClientRect();
    const box = popup.getBoundingClientRect();
    let left = rect.left;
    if (left + box.width > window.innerWidth - 8) {
      left = window.innerWidth - box.width - 8;
    }
    left = Math.max(8, left);
    let top = rect.bottom + 6;
    if (top + box.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - box.height - 6);
    }
    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
  }
}

function footnoteEditorDraft(footnote) {
  if (!footnote) {
    return {
      id: null,
      quote: '',
      comment: '',
      audios: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      start: -1,
      end: -1,
      occurrence: 0,
      anchorBefore: '',
      anchorAfter: '',
      anchorRatio: 0,
    };
  }
  return Object.assign({}, footnote, {
    audios: (footnote.audios || []).map((audio) => Object.assign({}, audio)),
  });
}

function openFootnoteEditor(footnote) {
  if (!currentFootnoteKey()) {
    showToast('Save the document before adding footnotes', 'error');
    return;
  }
  closeFootnotePopup();
  state.footnoteEditor = footnoteEditorDraft(footnote);
  const editing = !!(footnote && footnote.id);
  if (dom.footnoteTitle) {
    dom.footnoteTitle.textContent = editing ? 'Edit footnote' : 'Add footnote';
  }
  if (dom.footnoteQuoteInput) dom.footnoteQuoteInput.value = state.footnoteEditor.quote || '';
  if (dom.footnoteTextInput) dom.footnoteTextInput.value = state.footnoteEditor.comment || '';
  if (dom.footnoteDelete) dom.footnoteDelete.hidden = !editing;
  if (dom.footnoteOverlay) dom.footnoteOverlay.hidden = false;
  renderFootnoteEditorAudioList();
  updateFootnoteRecorderUI();
  window.setTimeout(() => {
    if (!state.footnoteEditor) return;
    const target = state.footnoteEditor.quote ? dom.footnoteTextInput : dom.footnoteQuoteInput;
    if (target) target.focus({ preventScroll: true });
  }, 20);
}

function openNewFootnoteEditor() {
  openNewFootnoteEditorWith(readFootnoteSelection());
}

function openNewFootnoteEditorWith(selection) {
  if (!currentFootnoteKey()) {
    showToast('Save the document before adding footnotes', 'error');
    return;
  }
  const draft = footnoteEditorDraft(null);
  if (selection) {
    draft.quote = selection.quote;
    Object.assign(
      draft,
      footnoteAnchorFor(selection.quote, {
        preferredStart: selection.start >= 0 ? selection.start : undefined,
      })
    );
  }
  openFootnoteEditor(draft);
}

let textContextMenuState = null;

function textContextMenuButton(label, hint, onSelect, primary) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.tabIndex = -1;
  if (primary) button.classList.add('text-context-primary');
  const name = document.createElement('span');
  name.textContent = label;
  button.appendChild(name);
  if (hint) {
    const key = document.createElement('span');
    key.className = 'text-context-hint';
    key.textContent = hint;
    button.appendChild(key);
  }
  button.addEventListener('click', onSelect);
  return button;
}

function textContextMenuSeparator() {
  const separator = document.createElement('div');
  separator.className = 'text-context-sep';
  separator.setAttribute('role', 'separator');
  return separator;
}

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    // Fall through to the selection-based copy used by older web views.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  } catch (error) {
    return false;
  }
}

async function readTextFromClipboard() {
  if (!navigator.clipboard || !navigator.clipboard.readText) return null;
  try {
    return await navigator.clipboard.readText();
  } catch (error) {
    return null;
  }
}

function cutContextSelection(surface, selection) {
  copyTextToClipboard(selection.raw || selection.quote);
  if (surface === 'editor' && editor && editor.somethingSelected()) {
    editor.replaceSelection('');
    editor.focus();
    return;
  }
  if (surface === 'code' && dom.codeInput) {
    const start = dom.codeInput.selectionStart;
    const end = dom.codeInput.selectionEnd;
    if (start === end) return;
    dom.codeInput.focus();
    dom.codeInput.setRangeText('', start, end, 'end');
    dom.codeInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

async function pasteContextSelection(surface) {
  const text = await readTextFromClipboard();
  if (text === null) {
    showToast('Could not read the clipboard', 'error');
    return;
  }
  if (!text) return;
  if (surface === 'editor' && editor) {
    editor.focus();
    editor.replaceSelection(text);
    return;
  }
  if (surface === 'code' && dom.codeInput) {
    const start = dom.codeInput.selectionStart;
    const end = dom.codeInput.selectionEnd;
    dom.codeInput.focus();
    dom.codeInput.setRangeText(text, start, end, 'end');
    dom.codeInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function selectAllContextSurface(surface) {
  if (surface === 'editor' && editor) {
    editor.focus();
    editor.execCommand('selectAll');
    return;
  }
  if (surface === 'code' && dom.codeInput) {
    dom.codeInput.focus();
    dom.codeInput.select();
  }
}

function closeTextContextMenu(restoreFocus) {
  const current = textContextMenuState;
  textContextMenuState = null;
  if (dom.textContextMenu) {
    dom.textContextMenu.hidden = true;
    dom.textContextMenu.textContent = '';
  }
  if (!restoreFocus || !current) return;
  if (current.surface === 'editor' && editor) {
    editor.focus();
  } else if (current.surface === 'code' && dom.codeInput) {
    dom.codeInput.focus();
  } else if (current.surface === 'preview' && dom.preview) {
    dom.preview.focus({ preventScroll: true });
  }
}

function positionTextContextMenu(menu, x, y) {
  menu.style.visibility = 'hidden';
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
  const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = Math.min(Math.max(8, x), maxLeft) + 'px';
  menu.style.top = Math.min(Math.max(8, y), maxTop) + 'px';
  menu.style.visibility = '';
}

function showTextContextMenu(event, surface) {
  const menu = dom.textContextMenu;
  if (!menu) return false;
  if (!currentFootnoteKey() || isReaderKind(state.kind)) return false;
  const selection = readFootnoteSelection(surface);
  if (!selection) return false;
  event.preventDefault();
  event.stopPropagation();
  closeTextContextMenu(false);
  textContextMenuState = { surface, selection };
  menu.textContent = '';
  const mod = isMacPlatform() ? '⌘' : 'Ctrl+';

  menu.appendChild(
    textContextMenuButton(
      'Add footnote',
      '',
      () => {
        const current = textContextMenuState;
        closeTextContextMenu(false);
        if (current) openNewFootnoteEditorWith(current.selection);
      },
      true
    )
  );
  menu.appendChild(textContextMenuSeparator());

  if (surface === 'editor' || surface === 'code') {
    menu.appendChild(
      textContextMenuButton('Cut', mod + 'X', () => {
        const current = textContextMenuState;
        if (!current) return;
        closeTextContextMenu(true);
        cutContextSelection(current.surface, current.selection);
      })
    );
  }
  menu.appendChild(
    textContextMenuButton('Copy', mod + 'C', () => {
      const current = textContextMenuState;
      if (!current) return;
      closeTextContextMenu(true);
      copyTextToClipboard(current.selection.raw || current.selection.quote).then((copied) => {
        if (!copied) showToast('Could not copy to the clipboard', 'error');
      });
    })
  );

  if (surface === 'editor' || surface === 'code') {
    menu.appendChild(
      textContextMenuButton('Paste', mod + 'V', () => {
        const current = textContextMenuState;
        if (!current) return;
        closeTextContextMenu(true);
        pasteContextSelection(current.surface);
      })
    );
    menu.appendChild(textContextMenuSeparator());
    menu.appendChild(
      textContextMenuButton('Select All', mod + 'A', () => {
        const current = textContextMenuState;
        if (!current) return;
        closeTextContextMenu(true);
        selectAllContextSurface(current.surface);
      })
    );
  }

  positionTextContextMenu(menu, event.clientX, event.clientY);
  const first = menu.querySelector('button');
  if (first) first.focus({ preventScroll: true });
  return true;
}

function setupTextContextMenu() {
  const menu = dom.textContextMenu;
  if (!menu) return;
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (menu.hidden || menu.contains(event.target)) return;
      closeTextContextMenu(false);
    },
    true
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (menu.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeTextContextMenu(true);
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = Array.from(menu.querySelectorAll('button'));
      if (!items.length) return;
      event.preventDefault();
      const index = items.indexOf(document.activeElement);
      const next =
        event.key === 'ArrowDown'
          ? (index + 1 + items.length) % items.length
          : (index - 1 + items.length) % items.length;
      items[next].focus();
    },
    true
  );
  window.addEventListener('resize', () => closeTextContextMenu(false));
  window.addEventListener('blur', () => closeTextContextMenu(false));
  const bind = (node, surface) => {
    if (!node) return;
    node.addEventListener(
      'contextmenu',
      (event) => showTextContextMenu(event, surface),
      true
    );
  };
  bind(dom.editor, 'editor');
  bind(dom.preview, 'preview');
  bind(dom.codeInput, 'code');
}

function closeFootnoteEditor() {
  if (state.footnoteRecorder) {
    stopFootnoteRecording().catch(() => {});
  }
  state.footnoteEditor = null;
  if (dom.footnoteOverlay) dom.footnoteOverlay.hidden = true;
  updateFootnoteRecorderUI();
}

function renderFootnoteEditorAudioList() {
  if (!dom.footnoteAudioList) return;
  dom.footnoteAudioList.textContent = '';
  const audios = (state.footnoteEditor && state.footnoteEditor.audios) || [];
  if (!audios.length) {
    const empty = document.createElement('div');
    empty.className = 'footnote-audio-empty';
    empty.textContent = 'No recordings yet.';
    dom.footnoteAudioList.appendChild(empty);
    return;
  }
  audios.forEach((audio, index) => {
    const item = buildFootnoteAudioItem(audio, {
      removable: true,
      onRemove: () => {
        if (!state.footnoteEditor) return;
        state.footnoteEditor.audios.splice(index, 1);
        renderFootnoteEditorAudioList();
      },
    });
    dom.footnoteAudioList.appendChild(item);
  });
}

function footnoteWaveformFromSamples(samples) {
  if (!samples || !samples.length) return '';
  const max = Math.max(...samples, 0.0001);
  const target = Math.min(samples.length, 120);
  const result = [];
  for (let index = 0; index < target; index++) {
    const start = Math.floor((index * samples.length) / target);
    const end = Math.max(
      start + 1,
      Math.floor(((index + 1) * samples.length) / target)
    );
    let peak = 0;
    for (let sampleIndex = start; sampleIndex < end && sampleIndex < samples.length; sampleIndex++) {
      if (samples[sampleIndex] > peak) peak = samples[sampleIndex];
    }
    result.push(Math.max(8, Math.min(100, Math.round((peak * 100) / max))));
  }
  return result.join(',');
}

function renderFootnoteLiveWaveform(samples) {
  if (!dom.footnoteRecordWaveform) return;
  dom.footnoteRecordWaveform.textContent = '';
  const recent = (samples || []).slice(-32);
  if (!recent.length) return;
  const max = Math.max(...recent, 0.001);
  for (const sample of recent) {
    const bar = document.createElement('span');
    bar.style.height = Math.max(3, Math.round((sample / max) * 24)) + 'px';
    dom.footnoteRecordWaveform.appendChild(bar);
  }
}

function updateFootnoteRecorderUI() {
  const recording = !!state.footnoteRecorder;
  if (dom.footnoteRecord) {
    dom.footnoteRecord.textContent = recording ? '■ Stop' : '● Record';
    dom.footnoteRecord.classList.toggle('is-recording', recording);
    dom.footnoteRecord.setAttribute('aria-pressed', String(recording));
    dom.footnoteRecord.disabled = !!state.footnoteStarting;
  }
  if (dom.footnoteRecordTime) dom.footnoteRecordTime.hidden = !recording;
  if (dom.footnoteRecordWaveform) dom.footnoteRecordWaveform.hidden = !recording;
  if (!recording && dom.footnoteRecordWaveform) dom.footnoteRecordWaveform.textContent = '';
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read the recording'));
    reader.readAsDataURL(blob);
  });
}

async function startFootnoteRecording() {
  if (state.footnoteRecorder || state.footnoteStarting) return;
  if (
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function' ||
    typeof MediaRecorder === 'undefined'
  ) {
    showToast('Audio recording is not supported in this window', 'error');
    return;
  }
  state.footnoteStarting = true;
  updateFootnoteRecorderUI();
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const candidates = [
      'audio/mp4',
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/ogg',
    ];
    let mime = '';
    for (const candidate of candidates) {
      if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(candidate)) {
        mime = candidate;
        break;
      }
    }
    let recorder;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (error) {
      recorder = new MediaRecorder(stream);
    }
    const chunks = [];
    const samples = [];
    let audioContext = null;
    let sampleTimer = null;
    let uiTimer = null;
    const startedAt = Date.now();
    const rec = {
      recorder,
      stream,
      chunks,
      samples,
      startedAt,
      audioContext,
      sampleTimer,
      uiTimer,
      stopped: false,
      finish: null,
    };
    rec.stopPromise = new Promise((resolve) => {
      rec.finish = (value) => {
        if (rec.stopped) return;
        rec.stopped = true;
        clearInterval(rec.sampleTimer);
        clearInterval(rec.uiTimer);
        try {
          stream.getTracks().forEach((track) => track.stop());
        } catch (error) {
          // Tracks may already be stopped.
        }
        try {
          if (rec.audioContext) rec.audioContext.close();
        } catch (error) {
          // Audio context may already be closed.
        }
        if (state.footnoteRecorder === rec) state.footnoteRecorder = null;
        updateFootnoteRecorderUI();
        resolve(value);
      };
    });
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    });
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        rec.audioContext = new AudioContextClass();
        const source = rec.audioContext.createMediaStreamSource(stream);
        const analyser = rec.audioContext.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        rec.sampleTimer = setInterval(() => {
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let index = 0; index < data.length; index++) {
            const value = (data[index] - 128) / 128;
            sum += value * value;
          }
          samples.push(Math.min(1, Math.sqrt(sum / data.length) * 4));
          if (samples.length > 600) samples.shift();
        }, 80);
      }
    } catch (error) {
      // The waveform is optional; recording still works without an analyser.
    }
    rec.uiTimer = setInterval(() => {
      if (dom.footnoteRecordTime) {
        dom.footnoteRecordTime.textContent = formatFootnoteDuration(Date.now() - startedAt);
      }
      renderFootnoteLiveWaveform(samples);
    }, 100);
    recorder.addEventListener('stop', async () => {
      const duration = Math.max(0, Date.now() - startedAt);
      const mimeType = recorder.mimeType || mime || 'audio/mp4';
      if (!chunks.length) {
        rec.finish(null);
        return;
      }
      const blob = new Blob(chunks, { type: mimeType });
      if (!blob.size) {
        rec.finish(null);
        return;
      }
      try {
        const data = await blobToBase64(blob);
        rec.finish({
          id: footnoteId('au'),
          file: null,
          mime: mimeType,
          duration,
          waveform: footnoteWaveformFromSamples(samples),
          createdAt: Date.now(),
          data,
        });
      } catch (error) {
        rec.finish(null);
      }
    });
    recorder.start(100);
    state.footnoteRecorder = rec;
    state.footnoteStarting = false;
    if (dom.footnoteRecordTime) dom.footnoteRecordTime.textContent = '0:00';
    updateFootnoteRecorderUI();
    renderFootnoteLiveWaveform(samples);
  } catch (error) {
    state.footnoteStarting = false;
    if (stream) {
      try {
        stream.getTracks().forEach((track) => track.stop());
      } catch (ignored) {
        // Ignore cleanup failures.
      }
    }
    updateFootnoteRecorderUI();
    showToast('Microphone access was denied or unavailable', 'error');
  }
}

function stopFootnoteRecording() {
  const rec = state.footnoteRecorder;
  if (!rec) return Promise.resolve(null);
  try {
    if (rec.recorder.state !== 'inactive') rec.recorder.stop();
    else if (rec.finish) rec.finish(null);
  } catch (error) {
    if (rec.finish) rec.finish(null);
  }
  return rec.stopPromise || Promise.resolve(null);
}

async function toggleFootnoteRecording() {
  if (state.footnoteStarting) return;
  if (state.footnoteRecorder) {
    const audio = await stopFootnoteRecording();
    if (audio && state.footnoteEditor) {
      state.footnoteEditor.audios = state.footnoteEditor.audios || [];
      state.footnoteEditor.audios.push(audio);
      renderFootnoteEditorAudioList();
    }
  } else {
    await startFootnoteRecording();
  }
}

async function saveFootnoteEditor() {
  const draft = state.footnoteEditor;
  if (!draft) return;
  if (dom.footnoteSave) dom.footnoteSave.disabled = true;
  try {
    if (state.footnoteRecorder) {
      const audio = await stopFootnoteRecording();
      if (audio) {
        draft.audios = draft.audios || [];
        draft.audios.push(audio);
      }
    }
    const quote = (dom.footnoteQuoteInput && dom.footnoteQuoteInput.value || '').trim();
    const comment = (dom.footnoteTextInput && dom.footnoteTextInput.value || '').trim();
    const audios = (draft.audios || []).map((audio) => Object.assign({}, audio));
    if (!quote && !comment && !audios.length) {
      showToast('Write a footnote or record a voice note first', 'error');
      return;
    }
    for (const audio of audios) {
      if (audio.data && !audio.file) {
        let saved;
        try {
          saved = await nativeRequest('footnote-audio-save', {
            id: audio.id,
            mime: audio.mime || 'audio/mp4',
            data: audio.data,
          });
        } catch (error) {
          showToast('Could not save the recording: ' + error.message, 'error');
          return;
        }
        audio.file = saved.file;
        audio.mime = saved.mime || audio.mime;
      }
    }
    const quoteChanged = quote !== String(draft.quote || '');
    const anchor = footnoteAnchorFor(
      quote,
      quoteChanged
        ? { occurrence: 0 }
        : {
            preferredStart: Number(draft.start) >= 0 ? Number(draft.start) : undefined,
            occurrence: draft.occurrence,
            anchorBefore: draft.anchorBefore,
            anchorAfter: draft.anchorAfter,
            anchorRatio: draft.anchorRatio,
          }
    );
    const now = Date.now();
    const next = Object.assign({}, draft, anchor, {
      id: draft.id || footnoteId('fn'),
      quote,
      comment,
      audios,
      createdAt: Number(draft.createdAt) || now,
      updatedAt: now,
    });
    const previous = state.footnotes;
    const existingIndex = previous.findIndex((item) => String(item.id) === String(next.id));
    if (existingIndex >= 0) {
      state.footnotes = previous.slice();
      state.footnotes[existingIndex] = next;
    } else {
      state.footnotes = previous.concat([next]);
    }
    try {
      await persistFootnotes();
    } catch (error) {
      state.footnotes = previous;
      showToast('Could not save the footnote: ' + error.message, 'error');
      return;
    }
    state.footnoteEditor = null;
    if (dom.footnoteOverlay) dom.footnoteOverlay.hidden = true;
    updateFootnoteRecorderUI();
    renderFootnotesPanel();
    applyFootnoteMarkers();
  } finally {
    if (dom.footnoteSave) dom.footnoteSave.disabled = false;
  }
}

async function deleteFootnoteFromEditor() {
  const draft = state.footnoteEditor;
  if (!draft || !draft.id) return;
  const previous = state.footnotes;
  state.footnotes = previous.filter((item) => String(item.id) !== String(draft.id));
  try {
    await persistFootnotes();
  } catch (error) {
    state.footnotes = previous;
    showToast('Could not delete the footnote: ' + error.message, 'error');
    return;
  }
  state.footnoteEditor = null;
  if (dom.footnoteOverlay) dom.footnoteOverlay.hidden = true;
  updateFootnoteRecorderUI();
  renderFootnotesPanel();
  applyFootnoteMarkers();
}

function footnoteMetadataComment(footnote) {
  const audios = (footnote.audios || [])
    .filter((audio) => audio && audio.file)
    .map((audio) => ({
      id: audio.id || '',
      file: audio.file,
      mime: audio.mime || '',
      duration: Number(audio.duration) || 0,
      waveform: String(audio.waveform || ''),
      createdAt: Number(audio.createdAt) || 0,
    }));
  const metadata = {
    id: String(footnote.id || ''),
    occurrence: Number(footnote.occurrence) || 0,
    anchorBefore: String(footnote.anchorBefore || ''),
    anchorAfter: String(footnote.anchorAfter || ''),
    anchorRatio: Number(footnote.anchorRatio) || 0,
    start: Number.isFinite(Number(footnote.start)) ? Number(footnote.start) : -1,
    end: Number.isFinite(Number(footnote.end)) ? Number(footnote.end) : -1,
    createdAt: Number(footnote.createdAt) || 0,
    updatedAt: Number(footnote.updatedAt) || 0,
    audios,
  };
  return (
    '<!-- esp-footnote: ' +
    JSON.stringify(metadata).replace(/--/g, '\\u002d\\u002d') +
    ' -->'
  );
}

function buildFootnotesMarkdown(documentMeta) {
  const footnotes = state.footnotes.slice().sort((left, right) => {
    const leftTime = Math.max(Number(left.createdAt) || 0, Number(left.updatedAt) || 0);
    const rightTime = Math.max(Number(right.createdAt) || 0, Number(right.updatedAt) || 0);
    if (leftTime !== rightTime) return rightTime - leftTime;
    return String(left.id).localeCompare(String(right.id));
  });
  let out = '# Footnotes\n';
  const name = String(state.docName || 'Untitled').trim() || 'Untitled';
  out += '\n## ' + name + '\n';
  const path = state.docPath || state.draftPath || '';
  if (path) out += '\nFile path: ' + path + '\n';
  if (documentMeta) {
    out +=
      '\n<!-- esp-document: ' +
      JSON.stringify(documentMeta).replace(/--/g, '\\u002d\\u002d') +
      ' -->\n';
  }
  for (const footnote of footnotes) {
    const body = String(footnote.comment || '').trim();
    const audios = Array.isArray(footnote.audios) ? footnote.audios : [];
    if (!body && !audios.length) continue;
    const time = Math.max(Number(footnote.createdAt) || 0, Number(footnote.updatedAt) || 0);
    if (time > 0) out += '\n_' + new Date(time).toLocaleString() + '_\n';
    const quote = String(footnote.quote || '').trim();
    if (quote) {
      out += '\n';
      for (const line of quote.split(/\r?\n/)) out += '> ' + line + '\n';
    }
    out += '\n' + body + '\n';
    out += '\n' + footnoteMetadataComment(footnote) + '\n';
  }
  return out;
}

function parseFootnotesMarkdown(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let section = null;
  let index = 0;
  const isSection = (line) => /^##\s+/.test(line);
  const isDate = (line) => /^_[^_].*_$/.test(String(line || '').trim());
  const pathPattern = /^(?:File path|Путь к файлу|文件路径)\s*[:：]\s*(.*)$/i;
  const documentMetaPattern = /^<!--\s*esp-document:\s*(\{.*\})\s*-->$/;
  const metaPattern = /^<!--\s*esp-footnote:\s*(\{.*\})\s*-->$/;
  const nextNonBlank = (from) => {
    let cursor = from;
    while (cursor < lines.length && lines[cursor].trim() === '') cursor++;
    return cursor < lines.length ? lines[cursor] : '';
  };
  while (index < lines.length) {
    const line = lines[index];
    if (isSection(line)) {
      section = {
        name: line.replace(/^##\s+/, '').trim(),
        path: '',
        meta: null,
        footnotes: [],
      };
      sections.push(section);
      index++;
      continue;
    }
    if (!section) {
      index++;
      continue;
    }
    const pathMatch = line.match(pathPattern);
    if (pathMatch) {
      section.path = pathMatch[1].trim();
      index++;
      continue;
    }
    const documentMetaMatch = line.trim().match(documentMetaPattern);
    if (documentMetaMatch) {
      try {
        section.meta = JSON.parse(documentMetaMatch[1]);
      } catch (error) {
        section.meta = null;
      }
      index++;
      continue;
    }
    if (isDate(line) && /^>\s?/.test(nextNonBlank(index + 1).trim())) {
      const block = { date: line.trim().slice(1, -1), quote: '', comment: '', meta: null };
      index++;
      while (index < lines.length && lines[index].trim() === '') index++;
      const quoteLines = [];
      while (index < lines.length && /^>\s?/.test(lines[index])) {
        quoteLines.push(lines[index].replace(/^>\s?/, ''));
        index++;
      }
      block.quote = quoteLines.join('\n').trim();
      const commentLines = [];
      while (index < lines.length) {
        const current = lines[index];
        if (isSection(current)) break;
        if (
          isDate(current) &&
          lines[index - 1] !== undefined &&
          lines[index - 1].trim() === '' &&
          /^>\s?/.test(nextNonBlank(index + 1).trim()) &&
          commentLines.join('\n').trim().length > 0
        ) {
          break;
        }
        const metaMatch = current.trim().match(metaPattern);
        if (metaMatch) {
          try {
            block.meta = JSON.parse(metaMatch[1]);
          } catch (error) {
            block.meta = null;
          }
          index++;
          continue;
        }
        commentLines.push(current);
        index++;
      }
      block.comment = commentLines.join('\n').trim();
      section.footnotes.push(block);
      continue;
    }
    index++;
  }
  return sections.filter((entry) => entry.footnotes.length);
}

function normalizeFootnotePath(path) {
  return String(path || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function parseFootnoteDate(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  const parsed = Date.parse(text);
  if (Number.isFinite(parsed)) return parsed;
  const match = text.match(
    /^(\d{1,2})[./](\d{1,2})[./](\d{4})[,\s]+(\d{1,2}):(\d{2})/
  );
  if (match) {
    return new Date(
      Number(match[3]),
      Number(match[2]) - 1,
      Number(match[1]),
      Number(match[4]),
      Number(match[5])
    ).getTime();
  }
  return 0;
}

const FOOTNOTE_KEYWORD_STOPWORDS = new Set(
  (
    'this that with from have were been they their them there these those ' +
    'which while where when what your yours about into more some such only ' +
    'than then also just very much many each every other another over under ' +
    'document markdown plain text file files title heading paragraph ' +
    'это как для что чтобы если когда который которая которые будет были ' +
    'есть или при про над под без его она они мы вы ты был была было быть ' +
    'документ файл файла файлы текст страница заметка'
  ).split(/\s+/)
);

function footnotePathSegments(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..');
}

function extractFootnoteKeywords(text) {
  const source = String(text || '').toLowerCase();
  const tokens = source.match(/[\p{L}\p{N}]{4,}/gu) || [];
  const counts = new Map();
  for (const token of tokens) {
    if (FOOTNOTE_KEYWORD_STOPWORDS.has(token) || /^\d+$/.test(token)) continue;
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      if (right[0].length !== left[0].length) return right[0].length - left[0].length;
      return left[0].localeCompare(right[0]);
    })
    .slice(0, 16)
    .map(([word]) => word);
}

async function sha256TextFallback(text) {
  try {
    if (window.crypto && window.crypto.subtle && typeof TextEncoder !== 'undefined') {
      const digest = await window.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(String(text || ''))
      );
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch (error) {
    // Fall through to an empty hash when Web Crypto is unavailable.
  }
  return '';
}

async function currentFootnoteFingerprint() {
  const path = state.docPath || state.draftPath || '';
  const text = currentText();
  try {
    const result = await nativeRequest('footnotes-fingerprint', { path, text });
    if (result && result.contentHash) {
      return {
        contentHash: String(result.contentHash),
        textHash: String(result.textHash || result.contentHash),
        hashAlgorithm: String(result.hashAlgorithm || 'sha256'),
        hashSource: String(result.hashSource || 'text'),
        size: Number(result.size) || text.length,
      };
    }
  } catch (error) {
    // Older shells: use Web Crypto for the editor text hash.
  }
  const textHash = await sha256TextFallback(text);
  return {
    contentHash: textHash,
    textHash,
    hashAlgorithm: 'sha256',
    hashSource: 'text',
    size: text.length,
  };
}

function buildFootnoteDocumentMeta(fingerprint) {
  const path = state.docPath || state.draftPath || '';
  const segments = footnotePathSegments(path);
  const fileName =
    segments.length > 0
      ? segments[segments.length - 1]
      : String(state.docName || 'Untitled');
  return {
    name: String(state.docName || fileName || 'Untitled'),
    fileName,
    path,
    pathSegments: segments.slice(-8),
    contentHash: String((fingerprint && fingerprint.contentHash) || ''),
    textHash: String((fingerprint && fingerprint.textHash) || ''),
    hashAlgorithm: String((fingerprint && fingerprint.hashAlgorithm) || 'sha256'),
    hashSource: String((fingerprint && fingerprint.hashSource) || 'text'),
    size: Number(fingerprint && fingerprint.size) || 0,
    keywords: extractFootnoteKeywords(currentText()),
    footnotesCount: state.footnotes.length,
  };
}

function normalizeFootnoteName(name) {
  return String(name || '').trim().toLowerCase();
}

function footnoteDocumentScore(candidate, context) {
  let score = 0;
  const reasons = [];
  const documentName = normalizeFootnoteName(
    candidate.fileName || candidate.name || footnotePathSegments(candidate.path).pop()
  );
  const currentName = normalizeFootnoteName(context.fileName);
  if (documentName && currentName) {
    if (documentName === currentName) {
      score += 60;
      reasons.push('file name');
    } else {
      const documentStem = documentName.replace(/\.[^.]+$/, '');
      const currentStem = currentName.replace(/\.[^.]+$/, '');
      if (documentStem && documentStem === currentStem) {
        score += 40;
        reasons.push('file stem');
      } else if (
        documentStem.length >= 3 &&
        currentStem.length >= 3 &&
        (documentStem.includes(currentStem) || currentStem.includes(documentStem))
      ) {
        score += 14;
        reasons.push('partial name');
      }
    }
  }
  const rawSegments = Array.isArray(candidate.pathSegments)
    ? candidate.pathSegments
    : footnotePathSegments(candidate.path);
  const documentSegments = rawSegments.map((segment) => normalizeFootnoteName(segment)).filter(Boolean);
  const currentSegments = context.pathSegments;
  // Compare the directory tail only; the file name itself has its own score
  // above, and documents are often renamed while their folders survive.
  const documentDirectories = documentSegments.slice(
    0,
    Math.max(0, documentSegments.length - 1)
  );
  const currentDirectories = currentSegments.slice(
    0,
    Math.max(0, currentSegments.length - 1)
  );
  let suffix = 0;
  const maxSegments = Math.min(documentDirectories.length, currentDirectories.length);
  for (let index = 1; index <= maxSegments; index++) {
    if (
      documentDirectories[documentDirectories.length - index] ===
      currentDirectories[currentDirectories.length - index]
    ) {
      suffix++;
    } else {
      break;
    }
  }
  if (suffix > 0) {
    score += suffix * 18;
    reasons.push('path suffix ' + suffix);
  }
  const documentSegmentSet = new Set(
    documentSegments.filter((segment) => segment.length >= 3 && !/^[a-z]:$/.test(segment))
  );
  const currentSegmentSet = new Set(
    currentSegments.filter((segment) => segment.length >= 3 && !/^[a-z]:$/.test(segment))
  );
  const sharedSegments = Array.from(documentSegmentSet).filter(
    (segment) =>
      currentSegmentSet.has(segment) &&
      segment !== documentSegments[documentSegments.length - 1]
  );
  if (sharedSegments.length) {
    score += Math.min(sharedSegments.length, 5) * 5;
    reasons.push('path parts ' + sharedSegments.length);
  }
  const keywords = Array.isArray(candidate.keywords)
    ? Array.from(
        new Set(
          candidate.keywords
            .map((keyword) => normalizeFootnoteName(keyword))
            .filter(Boolean)
        )
      )
    : [];
  if (keywords.length && context.text) {
    const haystack = context.text.toLowerCase();
    let hits = 0;
    for (const keyword of keywords) {
      if (haystack.includes(keyword)) hits++;
    }
    if (hits > 0) {
      score += Math.round(15 + (hits / keywords.length) * 40);
      reasons.push('keywords ' + hits + '/' + keywords.length);
    }
  }
  if (Number(candidate.size) > 0 && Number(context.size) > 0) {
    const difference =
      Math.abs(Number(candidate.size) - Number(context.size)) /
      Math.max(Number(candidate.size), Number(context.size));
    if (difference <= 0.03) {
      score += 10;
      reasons.push('size');
    } else if (difference <= 0.15) {
      score += 4;
      reasons.push('size near');
    }
  }
  return { score, reasons };
}

function chooseFootnoteDocument(candidates, context) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const hashMatches = candidates.filter((candidate) => {
    const contentHash = String(candidate.contentHash || '');
    const textHash = String(candidate.textHash || '');
    return (
      (contentHash && contentHash === context.contentHash) ||
      (textHash && textHash === context.textHash)
    );
  });
  if (hashMatches.length) {
    let best = hashMatches[0];
    let bestScore = -Infinity;
    for (const candidate of hashMatches) {
      const scored = footnoteDocumentScore(candidate, context);
      if (scored.score > bestScore) {
        bestScore = scored.score;
        best = candidate;
      }
    }
    return { document: best, method: 'hash', score: bestScore, reasons: ['SHA-256 content hash'] };
  }
  const scored = candidates
    .map((candidate) => ({
      document: candidate,
      ...footnoteDocumentScore(candidate, context),
    }))
    .sort((left, right) => right.score - left.score);
  if (candidates.length === 1) {
    return {
      document: scored[0].document,
      method: 'only',
      score: scored[0].score,
      reasons: scored[0].reasons,
    };
  }
  const best = scored[0];
  const runnerUp = scored[1];
  if (best.score < 20) return null;
  if (runnerUp && best.score - runnerUp.score < 5) return null;
  return {
    document: best.document,
    method: 'heuristics',
    score: best.score,
    reasons: best.reasons,
  };
}

function footnoteDraftFromMarkdownBlock(block) {
  const meta = block.meta || {};
  return {
    id: meta.id || null,
    quote: String(block.quote || '').trim(),
    comment: String(block.comment || '').trim(),
    audios: Array.isArray(meta.audios) ? meta.audios : [],
    occurrence: meta.occurrence,
    anchorBefore: meta.anchorBefore,
    anchorAfter: meta.anchorAfter,
    anchorRatio: meta.anchorRatio,
    start: Number.isFinite(Number(meta.start)) ? Number(meta.start) : undefined,
    end: Number.isFinite(Number(meta.end)) ? Number(meta.end) : undefined,
    createdAt: Number(meta.createdAt) || 0,
    updatedAt: Number(meta.updatedAt) || 0,
    date: block.date || '',
  };
}

async function exportFootnotes() {
  if (!state.footnotes.length) {
    showToast('There are no footnotes to export', 'error');
    return;
  }
  const files = [];
  const seen = new Set();
  for (const footnote of state.footnotes) {
    for (const audio of footnote.audios || []) {
      if (!audio.file || seen.has(audio.file)) continue;
      seen.add(audio.file);
      try {
        const entry = await footnoteAudioData(audio);
        files.push({ file: audio.file, mime: audio.mime || entry.mime, data: entry.data });
      } catch (error) {
        // Export the text footnote even if one recording cannot be read.
      }
    }
  }
  const base = String(state.docName || 'Untitled').replace(/\.[^.]+$/, '');
  try {
    const fingerprint = await currentFootnoteFingerprint();
    const documentMeta = buildFootnoteDocumentMeta(fingerprint);
    const manifest = {
      format: 'esp-footnotes',
      version: 2,
      createdAt: Date.now(),
      hashAlgorithm: 'sha256',
      documents: [
        Object.assign({}, documentMeta, {
          footnotes: footnotesForStorage(),
        }),
      ],
      audio: files.map((file) => ({ file: file.file, mime: file.mime })),
    };
    const result = await nativeRequest(
      'footnotes-export-request',
      {
        text: buildFootnotesMarkdown(documentMeta),
        manifest,
        files,
        name: base + ' - Footnotes.zip',
        title: 'Export footnotes archive',
      },
      120000
    );
    if (result.cancelled) return;
    showToast('Exported ' + (result.name || 'footnotes zip'), 'success');
  } catch (error) {
    showToast('Could not export footnotes: ' + error.message, 'error');
  }
}

async function importFootnotes() {
  if (!currentFootnoteKey()) {
    showToast('Save the document before importing footnotes', 'error');
    return;
  }
  try {
    const result = await nativeRequest('footnotes-import-request', {}, 120000);
    if (result.cancelled) return;
    const sections = parseFootnotesMarkdown(result.text || '');
    const manifest =
      result.manifest && typeof result.manifest === 'object' ? result.manifest : null;
    const manifestDocuments =
      manifest && Array.isArray(manifest.documents) ? manifest.documents : [];
    const candidates = [];
    if (manifestDocuments.length) {
      for (const document of manifestDocuments) {
        const meta = Object.assign({}, document);
        const matchedSection =
          sections.find((section) => {
            const sectionMeta = section.meta || {};
            if (meta.contentHash && sectionMeta.contentHash === meta.contentHash) {
              return true;
            }
            if (meta.textHash && sectionMeta.textHash === meta.textHash) {
              return true;
            }
            return (
              meta.name &&
              section.name === meta.name &&
              (!meta.path ||
                !section.path ||
                normalizeFootnotePath(meta.path) === normalizeFootnotePath(section.path))
            );
          }) || (sections.length === 1 ? sections[0] : null);
        let footnotes = Array.isArray(meta.footnotes) ? meta.footnotes.slice() : [];
        if (!footnotes.length && matchedSection) {
          footnotes = matchedSection.footnotes.map(footnoteDraftFromMarkdownBlock);
        }
        candidates.push(
          Object.assign({}, meta, {
            name: meta.name || (matchedSection && matchedSection.name) || '',
            path: meta.path || (matchedSection && matchedSection.path) || '',
            footnotes,
          })
        );
      }
    } else {
      for (const section of sections) {
        const meta = section.meta || {};
        candidates.push(
          Object.assign({}, meta, {
            name: section.name || meta.name || '',
            path: section.path || meta.path || '',
            footnotes: section.footnotes.map(footnoteDraftFromMarkdownBlock),
          })
        );
      }
    }
    if (!candidates.length) {
      showToast('No footnotes found in the file', 'error');
      return;
    }
    const fingerprint = await currentFootnoteFingerprint();
    const currentPath = state.docPath || state.draftPath || '';
    const currentSegments = footnotePathSegments(currentPath)
      .map((segment) => normalizeFootnoteName(segment))
      .filter(Boolean);
    const currentFileName = currentSegments.length
      ? currentSegments[currentSegments.length - 1]
      : String(state.docName || '');
    const choice = chooseFootnoteDocument(candidates, {
      contentHash: fingerprint.contentHash,
      textHash: fingerprint.textHash,
      fileName: currentFileName,
      pathSegments: currentSegments,
      text: currentText(),
      size: Number(fingerprint.size) || 0,
    });
    if (!choice) {
      showToast(
        'The archive contains footnotes for several documents; none matches the current document',
        'error'
      );
      return;
    }
    const chosen = choice.document;
    const audioByFile = new Map();
    for (const entry of result.audioFiles || []) {
      const name = String(entry.file || '');
      if (!name) continue;
      audioByFile.set(name, entry);
      const base = footnotePathSegments(name).pop();
      if (base) audioByFile.set(base, entry);
    }
    const quoteCounts = new Map();
    const additions = [];
    for (const raw of chosen.footnotes || []) {
      const meta = raw || {};
      const quote = String(meta.quote || '').trim();
      const comment = String(meta.comment || '').trim();
      const metaAudios = Array.isArray(meta.audios) ? meta.audios : [];
      if (!quote && !comment && !metaAudios.length) continue;
      let occurrence = Number.isFinite(Number(meta.occurrence)) ? Number(meta.occurrence) : null;
      if (occurrence === null) occurrence = quoteCounts.get(quote) || 0;
      quoteCounts.set(quote, Math.max(quoteCounts.get(quote) || 0, occurrence + 1));
      const anchor = footnoteAnchorFor(quote, {
        occurrence,
        anchorBefore: meta.anchorBefore,
        anchorAfter: meta.anchorAfter,
        anchorRatio: meta.anchorRatio,
        preferredStart:
          Number.isFinite(Number(meta.start)) && Number(meta.start) >= 0
            ? Number(meta.start)
            : undefined,
      });
      const audios = [];
      for (const audioMeta of metaAudios) {
        const original =
          audioByFile.get(String(audioMeta.file || '')) ||
          audioByFile.get(footnotePathSegments(audioMeta.file).pop() || '');
        if (!original) continue;
        const newId = footnoteId('au');
        let saved;
        try {
          saved = await nativeRequest('footnote-audio-save', {
            id: newId,
            mime: original.mime || audioMeta.mime || 'audio/mp4',
            data: original.data,
          });
        } catch (error) {
          continue;
        }
        audios.push({
          id: newId,
          file: saved.file,
          mime: saved.mime || original.mime || audioMeta.mime || 'audio/mp4',
          duration: Number(audioMeta.duration) || 0,
          waveform: String(audioMeta.waveform || ''),
          createdAt: Number(audioMeta.createdAt) || Date.now(),
        });
      }
      let createdAt = Number(meta.createdAt) || 0;
      if (!createdAt && meta.date) {
        createdAt = parseFootnoteDate(meta.date) || 0;
      }
      if (!createdAt) createdAt = Date.now();
      const updatedAt = Number(meta.updatedAt) || createdAt;
      const id =
        meta.id && !footnoteById(meta.id) && !additions.some((entry) => entry.id === meta.id)
          ? String(meta.id)
          : footnoteId('fn');
      additions.push(
        Object.assign({ id, quote, comment, audios, createdAt, updatedAt }, anchor)
      );
    }
    if (!additions.length) {
      showToast('No footnotes found in the file', 'error');
      return;
    }
    state.footnotes = state.footnotes.concat(additions);
    try {
      await persistFootnotes();
    } catch (error) {
      state.footnotes = state.footnotes.filter(
        (entry) => !additions.some((added) => added.id === entry.id)
      );
      throw error;
    }
    renderFootnotesPanel();
    applyFootnoteMarkers();
    setFootnotesPanelOpen(true);
    const matchLabel =
      choice.method === 'hash'
        ? ' (SHA-256 match)'
        : choice.method === 'heuristics' && choice.reasons && choice.reasons.length
          ? ' (' + choice.reasons.slice(0, 2).join(', ') + ')'
          : '';
    showToast(
      'Imported ' +
        additions.length +
        (additions.length === 1 ? ' footnote' : ' footnotes') +
        ' from ' +
        (chosen.name || chosen.fileName || 'archive') +
        matchLabel,
      'success'
    );
  } catch (error) {
    showToast('Could not import footnotes: ' + error.message, 'error');
  }
}

/* ------------------------------------------------------------------ *
 * Read-only viewers: PDF, EPUB and CBZ
 * ------------------------------------------------------------------ */
function base64ToBytes(base64) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function readDocumentBytes(path) {
  const result = await nativeRequest(
    'read-file-bytes',
    { path },
    180000
  );
  return { bytes: base64ToBytes(result.data), size: Number(result.size) || 0 };
}

async function ensureJSZip() {
  if (!window.JSZip) await loadScript(ASSET_BASE + 'vendor/jszip/jszip.min.js');
  if (!window.JSZip) throw new Error('JSZip could not be loaded');
  return window.JSZip;
}

async function ensurePdfJs() {
  if (!window.pdfjsLib) await loadScript(ASSET_BASE + 'vendor/pdfjs/pdf.min.js');
  if (!window.pdfjsLib) throw new Error('PDF.js could not be loaded');
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    ASSET_BASE + 'vendor/pdfjs/pdf.worker.min.js';
  return window.pdfjsLib;
}

function readerButton(label, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'reader-toolbar-btn i18n-ui';
  button.textContent = label;
  if (title) button.title = title;
  if (title) button.setAttribute('aria-label', title);
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

function readerMessage(text, error) {
  const host = document.createElement('div');
  host.className = 'reader-message i18n-ui' + (error ? ' is-error' : '');
  if (!error) {
    const spinner = document.createElement('span');
    spinner.className = 'doc-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    host.appendChild(spinner);
  }
  const label = document.createElement('p');
  label.textContent = text;
  host.appendChild(label);
  return host;
}

function destroyReader(reader) {
  if (!reader) return;
  if (reader.scrollHandler && dom.previewPane) {
    dom.previewPane.removeEventListener('scroll', reader.scrollHandler);
    reader.scrollHandler = null;
  }
  if (reader.resizeHandler) {
    window.removeEventListener('resize', reader.resizeHandler);
    reader.resizeHandler = null;
  }
  try {
    if (reader.observer) reader.observer.disconnect();
  } catch (error) {
    // Ignore observer cleanup failures.
  }
  if (reader.kind === 'pdf') {
    try {
      if (reader.renderTasks) {
        for (const task of reader.renderTasks.values()) task.cancel();
      }
    } catch (error) {
      // Ignore render task cleanup failures.
    }
    try {
      if (reader.doc && typeof reader.doc.destroy === 'function') {
        reader.doc.destroy();
      }
    } catch (error) {
      // Ignore PDF document cleanup failures.
    }
  }
  if (Array.isArray(reader.objectUrls)) {
    for (const url of reader.objectUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        // Ignore URL cleanup failures.
      }
    }
  }
}

function resetReaderViewer() {
  destroyReader(state.reader);
  state.reader = null;
  state.readerSequence++;
}

function renderReaderDocument() {
  if (!isReaderKind(state.kind)) return;
  const reader = state.reader;
  const type = state.kind.toUpperCase();
  if (!reader || reader.kind !== state.kind) {
    dom.preview.replaceChildren(readerMessage('Loading ' + type + '…'));
    return;
  }
  if (reader.status === 'loading') {
    dom.preview.replaceChildren(readerMessage('Loading ' + type + '…'));
    return;
  }
  if (reader.status === 'error') {
    dom.preview.replaceChildren(
      readerMessage(reader.error || 'Could not open ' + type, true)
    );
    return;
  }
  if (reader.kind === 'pdf') {
    renderPdfViewer(reader);
    return;
  }
  if (reader.kind === 'epub') {
    renderEpubViewer(reader);
    return;
  }
  if (reader.kind === 'cbz') {
    renderCbzViewer(reader);
  }
}

async function loadReaderDocument(kind) {
  const pendingLoad = state.pendingDocLoad;
  const path = state.docPath;
  const sequence = ++state.readerSequence;
  destroyReader(state.reader);
  state.reader = { kind, status: 'loading', path };
  updateWorkspaceDocumentToc([]);
  renderReaderDocument();
  updateStats();
  if (!path) {
    state.reader = { kind, status: 'error', error: 'The document has no file path', path };
    renderReaderDocument();
    updateStats();
    window.requestAnimationFrame(() => completePendingDocumentLoad(pendingLoad));
    return;
  }
  try {
    const { bytes, size } = await readDocumentBytes(path);
    if (sequence !== state.readerSequence || state.docPath !== path || state.kind !== kind) {
      return;
    }
    let reader;
    if (kind === 'cbz') {
      reader = await buildCbzReader(bytes);
    } else if (kind === 'epub') {
      reader = await buildEpubReader(bytes);
    } else {
      reader = await buildPdfReader(bytes);
    }
    if (sequence !== state.readerSequence) {
      destroyReader(reader);
      return;
    }
    reader.fileSize = size;
    reader.status = 'ready';
    state.reader = reader;
    renderReaderDocument();
    updateStats();
    if (reader.kind === 'epub') {
      updateWorkspaceDocumentToc(epubWorkspaceToc(reader));
    } else if (reader.kind === 'pdf') {
      updateWorkspaceDocumentToc(pdfWorkspaceToc(reader));
    } else {
      updateWorkspaceDocumentToc([]);
    }
    if (reader.kind === 'pdf') {
      await renderPdfVisiblePages(reader);
      window.requestAnimationFrame(() => completePendingDocumentLoad(pendingLoad));
    } else {
      window.requestAnimationFrame(() => completePendingDocumentLoad(pendingLoad));
    }
  } catch (error) {
    if (sequence !== state.readerSequence) return;
    state.reader = {
      kind,
      status: 'error',
      path,
      error: String((error && error.message) || error || 'Could not open the file'),
    };
    renderReaderDocument();
    updateStats();
    window.requestAnimationFrame(() => completePendingDocumentLoad(pendingLoad));
  }
}

function naturalCompareNames(left, right) {
  const a = String(left || '').replace(/\\/g, '/').toLowerCase();
  const b = String(right || '').replace(/\\/g, '/').toLowerCase();
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a[i];
    const cb = b[j];
    if (ca >= '0' && ca <= '9' && cb >= '0' && cb <= '9') {
      let aStart = i;
      while (i < a.length && a[i] >= '0' && a[i] <= '9') i++;
      let bStart = j;
      while (j < b.length && b[j] >= '0' && b[j] <= '9') j++;
      let aSig = aStart;
      while (aSig < i - 1 && a[aSig] === '0') aSig++;
      let bSig = bStart;
      while (bSig < j - 1 && b[bSig] === '0') bSig++;
      const aLen = i - aSig;
      const bLen = j - bSig;
      if (aLen !== bLen) return aLen - bLen;
      for (let k = 0; k < aLen; k++) {
        const diff = a.charCodeAt(aSig + k) - b.charCodeAt(bSig + k);
        if (diff) return diff;
      }
      continue;
    }
    if (ca !== cb) return ca < cb ? -1 : 1;
    i++;
    j++;
  }
  return a.length - b.length;
}

function imageMimeFromName(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return '';
}

function genericMimeFromName(name) {
  const lower = String(name || '').toLowerCase();
  const image = imageMimeFromName(lower);
  if (image) return image;
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  if (lower.endsWith('.woff')) return 'font/woff';
  if (lower.endsWith('.ttf')) return 'font/ttf';
  if (lower.endsWith('.otf')) return 'font/otf';
  if (lower.endsWith('.ttc')) return 'font/collection';
  if (lower.endsWith('.xhtml') || lower.endsWith('.html') || lower.endsWith('.htm')) {
    return 'application/xhtml+xml';
  }
  if (lower.endsWith('.xml')) return 'application/xml';
  if (lower.endsWith('.ncx')) return 'application/x-dtbncx+xml';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function isCbzPageName(name) {
  return !!imageMimeFromName(name);
}

function isCbzJunkName(name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  if (lower.startsWith('__macosx/') || lower.includes('/__macosx/')) return true;
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  return base.startsWith('.') || base === 'thumbs.db' || base === 'desktop.ini';
}

async function buildCbzReader(bytes) {
  const JSZip = await ensureJSZip();
  const zip = await JSZip.loadAsync(bytes);
  const entries = [];
  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const name = String(relativePath || '').replace(/\\/g, '/');
    if (isCbzJunkName(name) || !isCbzPageName(name)) return;
    entries.push({ name, entry });
  });
  entries.sort((left, right) => naturalCompareNames(left.name, right.name));
  if (!entries.length) throw new Error('No images found in this CBZ archive');
  if (entries.length > 2000) throw new Error('The CBZ archive contains too many pages');
  const pages = [];
  const objectUrls = [];
  let total = 0;
  try {
    for (const item of entries) {
      let blob = await item.entry.async('blob');
      const mime = imageMimeFromName(item.name);
      if (mime && blob.type !== mime) blob = new Blob([blob], { type: mime });
      total += blob.size;
      if (total > 512 * 1024 * 1024) {
        throw new Error('The CBZ pages are too large to unpack');
      }
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      pages.push({ name: item.name, url });
    }
  } catch (error) {
    for (const url of objectUrls) URL.revokeObjectURL(url);
    throw error;
  }
  return {
    kind: 'cbz',
    status: 'ready',
    pages,
    objectUrls,
    currentPage: 0,
    observer: null,
  };
}

function updateCbzPageLabel(reader) {
  if (!reader) return;
  const total = reader.pages.length;
  const current = Math.max(1, Math.min(total, (Number(reader.currentPage) || 0) + 1));
  if (reader.pageInput && document.activeElement !== reader.pageInput) {
    reader.pageInput.value = String(current);
  }
}

function scrollToCbzPage(reader, index) {
  if (!reader || !reader.pageElements) return;
  const target = reader.pageElements[index];
  if (!target) return;
  reader.currentPage = index;
  updateCbzPageLabel(reader);
  target.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function renderCbzViewer(reader) {
  if (reader.container && reader.container.isConnected) return;
  const container = document.createElement('div');
  container.className = 'reader-view cbz-view';
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';
  const title = document.createElement('span');
  title.className = 'reader-toolbar-title';
  title.textContent = state.docName || 'Comic';
  const spacer = document.createElement('span');
  spacer.className = 'reader-toolbar-spacer';
  const prev = readerButton('‹', 'Previous page', () => {
    scrollToCbzPage(reader, Math.max(0, (reader.currentPage || 0) - 1));
  });
  const pageInput = document.createElement('input');
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.max = String(reader.pages.length);
  pageInput.value = '1';
  pageInput.className = 'reader-page-input i18n-ui';
  pageInput.setAttribute('aria-label', 'Page number');
  const pageLabel = document.createElement('span');
  pageLabel.className = 'reader-page-label';
  pageLabel.textContent = '/ ' + reader.pages.length;
  const next = readerButton('›', 'Next page', () => {
    scrollToCbzPage(
      reader,
      Math.min(reader.pages.length - 1, (reader.currentPage || 0) + 1)
    );
  });
  const jump = () => {
    const value = Math.max(
      1,
      Math.min(reader.pages.length, Number(pageInput.value) || 1)
    );
    pageInput.value = String(value);
    scrollToCbzPage(reader, value - 1);
  };
  pageInput.addEventListener('change', jump);
  pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jump();
    }
  });
  toolbar.append(title, spacer, prev, pageInput, pageLabel, next);
  reader.pageInput = pageInput;
  const pagesHost = document.createElement('div');
  pagesHost.className = 'cbz-pages';
  const pageElements = [];
  reader.pages.forEach((page, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'cbz-page-wrap';
    wrap.dataset.page = String(index);
    const img = document.createElement('img');
    img.className = 'cbz-page';
    img.alt = 'Page ' + (index + 1);
    img.loading = index < 4 ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.src = page.url;
    wrap.appendChild(img);
    pagesHost.appendChild(wrap);
    pageElements.push(wrap);
  });
  container.append(toolbar, pagesHost);
  dom.preview.replaceChildren(container);
  reader.container = container;
  reader.pageElements = pageElements;
  reader.pageLabel = pageLabel;
  updateCbzPageLabel(reader);
  pagesHost.addEventListener('click', (event) => {
    const img = event.target.closest && event.target.closest('.cbz-page');
    if (img) openViewer(img);
  });
  if ('IntersectionObserver' in window) {
    try {
      reader.observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const index = Number(entry.target.dataset.page);
            if (Number.isFinite(index) && index !== reader.currentPage) {
              reader.currentPage = index;
              updateCbzPageLabel(reader);
            }
          }
        },
        {
          root: dom.previewPane,
          rootMargin: '-45% 0px -45% 0px',
          threshold: 0,
        }
      );
      pageElements.forEach((element) => reader.observer.observe(element));
    } catch (error) {
      reader.observer = null;
    }
  }
}

function normalizeZipPath(value) {
  const parts = [];
  for (const part of String(value || '').replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

function zipPathDirectory(value) {
  const normalized = normalizeZipPath(value);
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(0, index) : '';
}

function normalizeEpubHref(baseDirectory, href) {
  let raw = String(href || '').trim();
  if (!raw) return null;
  raw = raw.split('#')[0].split('?')[0];
  if (!raw) return null;
  try {
    raw = decodeURIComponent(raw);
  } catch (error) {
    // Keep the raw path when it is not valid percent encoding.
  }
  if (raw.startsWith('/')) return normalizeZipPath(raw.slice(1));
  const base = normalizeZipPath(baseDirectory);
  return normalizeZipPath(base ? base + '/' + raw : raw);
}

function epubElements(root, localName) {
  if (!root) return [];
  try {
    return Array.from(root.getElementsByTagNameNS('*', localName));
  } catch (error) {
    return Array.from(root.getElementsByTagName(localName));
  }
}

function epubXmlParserError(doc) {
  if (!doc) return true;
  try {
    if (doc.getElementsByTagName('parsererror').length) return true;
    if (doc.getElementsByTagNameNS('*', 'parsererror').length) return true;
  } catch (error) {
    return false;
  }
  return false;
}

function parseEpubXml(text, fallbackHtml) {
  const parser = new DOMParser();
  let doc = parser.parseFromString(text, 'application/xml');
  if (epubXmlParserError(doc) && fallbackHtml) {
    doc = parser.parseFromString(text, 'text/html');
  }
  if (!doc || epubXmlParserError(doc)) {
    throw new Error('Invalid XML in EPUB');
  }
  return doc;
}

async function buildEpubReader(bytes) {
  await ensureJSZip();
  if (!window.DOMPurify) await loadScript(ASSET_BASE + 'vendor/purify.min.js');
  const JSZip = window.JSZip;
  const zip = await JSZip.loadAsync(bytes);
  const files = new Map();
  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    files.set(normalizeZipPath(relativePath), entry);
  });
  const containerEntry = files.get('META-INF/container.xml');
  if (!containerEntry) throw new Error('EPUB container.xml was not found');
  const containerDoc = parseEpubXml(await containerEntry.async('string'), false);
  const rootfiles = epubElements(containerDoc, 'rootfile');
  const rootfile = rootfiles[0];
  if (!rootfile) throw new Error('EPUB package document was not found');
  const opfPath =
    rootfile.getAttribute('full-path') ||
    rootfile.getAttribute('fullpath') ||
    '';
  if (!opfPath) throw new Error('EPUB package document has no path');
  const opfEntry = files.get(normalizeZipPath(opfPath));
  if (!opfEntry) throw new Error('EPUB package document is missing');
  const opfDirectory = zipPathDirectory(opfPath);
  const opfDoc = parseEpubXml(await opfEntry.async('string'), false);
  const manifest = new Map();
  for (const item of epubElements(opfDoc, 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (!id || !href) continue;
    const path = normalizeEpubHref(opfDirectory, href);
    if (!path) continue;
    manifest.set(id, {
      id,
      path,
      mediaType: String(item.getAttribute('media-type') || ''),
      properties: String(item.getAttribute('properties') || ''),
    });
  }
  const metadata = epubElements(opfDoc, 'metadata')[0] || opfDoc;
  const titleNode = epubElements(metadata, 'title')[0];
  const title = titleNode ? String(titleNode.textContent || '').trim() : '';
  const authors = epubElements(metadata, 'creator')
    .map((node) => String(node.textContent || '').trim())
    .filter(Boolean);
  let coverPath = '';
  for (const item of manifest.values()) {
    if (item.properties.split(/\s+/).includes('cover-image')) {
      coverPath = item.path;
      break;
    }
  }
  if (!coverPath) {
    for (const meta of epubElements(metadata, 'meta')) {
      if (String(meta.getAttribute('name') || '').toLowerCase() === 'cover') {
        const cover = manifest.get(meta.getAttribute('content') || '');
        if (cover) coverPath = cover.path;
      }
    }
  }
  const spineItems = [];
  for (const itemref of epubElements(opfDoc, 'itemref')) {
    if (String(itemref.getAttribute('linear') || '').toLowerCase() === 'no') continue;
    const item = manifest.get(itemref.getAttribute('idref') || '');
    if (item && files.has(item.path)) spineItems.push(item);
  }
  if (!spineItems.length) {
    for (const item of manifest.values()) {
      if (
        /^(application\/xhtml\+xml|text\/html)$/i.test(item.mediaType) &&
        files.has(item.path)
      ) {
        spineItems.push(item);
      }
    }
  }
  if (!spineItems.length) throw new Error('EPUB has no readable chapters');
  const spineIndex = new Map();
  spineItems.forEach((item, index) => spineIndex.set(item.path, index));

  const objectUrls = [];
  const resourceUrls = new Map();
  async function resourceUrl(path) {
    const normalized = normalizeZipPath(path);
    if (resourceUrls.has(normalized)) return resourceUrls.get(normalized);
    const entry = files.get(normalized);
    if (!entry) return '';
    let blob = await entry.async('blob');
    const mime = genericMimeFromName(normalized);
    if (mime && blob.type !== mime) blob = new Blob([blob], { type: mime });
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    resourceUrls.set(normalized, url);
    return url;
  }
  async function rewriteCssUrls(css, cssDirectory) {
    let out = String(css || '');
    const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
    const replacements = new Map();
    for (const match of out.matchAll(pattern)) {
      const raw = String(match[2] || '').trim();
      if (!raw || replacements.has(match[0])) continue;
      let replacement = null;
      if (/^data:/i.test(raw) || raw.startsWith('#')) {
        replacement = null;
      } else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
        replacement = 'data:,';
      } else {
        const path = normalizeEpubHref(cssDirectory, raw);
        replacement = (path && (await resourceUrl(path))) || 'data:,';
      }
      if (replacement !== null) replacements.set(match[0], 'url("' + replacement + '")');
    }
    for (const [from, to] of replacements) out = out.split(from).join(to);
    out = out.replace(/@import[^;]+;/gi, '');
    out = out.replace(/\b(?:expression|behavior)\s*[:(]/gi, '');
    out = out.replace(/javascript\s*:/gi, '');
    return out;
  }

  const cssBlocks = [];
  for (const item of manifest.values()) {
    if (item.mediaType.toLowerCase() !== 'text/css') continue;
    if (!files.has(item.path)) continue;
    try {
      const css = await files.get(item.path).async('string');
      cssBlocks.push(await rewriteCssUrls(css, zipPathDirectory(item.path)));
    } catch (error) {
      // Skip unreadable stylesheets.
    }
  }
  if (coverPath) {
    const coverUrl = await resourceUrl(coverPath);
    if (coverUrl) cssBlocks.push('.epub-cover{text-align:center;margin:0 0 28px;} .epub-cover img{max-width:100%;height:auto;max-height:80vh;}');
  }

  const chapterHtml = [];
  const inlineStyles = [];
  const chapterToc = [];
  let chapterCounter = 0;
  for (const item of spineItems) {
    const entry = files.get(item.path);
    if (!entry) continue;
    const chapterDirectory = zipPathDirectory(item.path);
    let doc;
    try {
      doc = parseEpubXml(await entry.async('string'), true);
    } catch (error) {
      continue;
    }
    for (const style of epubElements(doc, 'style')) {
      try {
        inlineStyles.push(await rewriteCssUrls(style.textContent || '', chapterDirectory));
      } catch (error) {
        // Skip malformed inline stylesheet.
      }
      style.remove();
    }
    const bodyRoot = doc.body || epubElements(doc, 'body')[0] || doc.documentElement;
    if (!bodyRoot) continue;
    const rawHtml = bodyRoot.innerHTML || new XMLSerializer().serializeToString(bodyRoot);
    const sanitized = window.DOMPurify.sanitize(rawHtml, {
      USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
      FORBID_TAGS: [
        'script', 'iframe', 'object', 'embed', 'form', 'input', 'button',
        'select', 'textarea', 'base', 'meta', 'link', 'style', 'audio', 'video',
      ],
      FORBID_ATTR: ['srcset', 'ping', 'autofocus', 'contenteditable'],
    });
    const template = document.createElement('template');
    template.innerHTML = sanitized;
    const body = template.content;
    const headingNode = body.querySelector('h1, h2, h3, h4, h5, h6');
    let chapterLabel = headingNode
      ? codeNavCollapse(headingNode.textContent, 90)
      : '';
    if (!chapterLabel) {
      const chapterTitleNode = epubElements(doc, 'title')[0];
      chapterLabel = chapterTitleNode
        ? codeNavCollapse(chapterTitleNode.textContent, 90)
        : '';
    }
    if (!chapterLabel) chapterLabel = 'Chapter ' + (chapterCounter + 1);
    chapterToc.push({
      index: spineIndex.get(item.path),
      label: chapterLabel,
    });
    for (const image of Array.from(body.querySelectorAll('img, image'))) {
      const raw =
        image.getAttribute('src') ||
        image.getAttribute('href') ||
        image.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
        '';
      let url = '';
      if (/^data:/i.test(raw)) url = raw;
      else if (raw && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
        url = await resourceUrl(normalizeEpubHref(chapterDirectory, raw));
      }
      if (!url) {
        image.remove();
        continue;
      }
      if (image.tagName.toLowerCase() === 'image') {
        image.setAttribute('href', url);
        image.removeAttribute('xlink:href');
      } else {
        image.setAttribute('src', url);
      }
      image.setAttribute('loading', 'lazy');
    }
    for (const anchor of Array.from(body.querySelectorAll('a[href]'))) {
      const href = anchor.getAttribute('href') || '';
      if (!href || href.startsWith('#')) continue;
      if (/^(?:https?:|mailto:|tel:)/i.test(href)) {
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer');
        continue;
      }
      const target = normalizeEpubHref(chapterDirectory, href);
      if (target && spineIndex.has(target)) {
        anchor.setAttribute('href', '#chapter-' + spineIndex.get(target));
      } else {
        anchor.removeAttribute('href');
      }
    }
    for (const element of Array.from(body.querySelectorAll('[style]'))) {
      const style = element.getAttribute('style') || '';
      if (/url\s*\(/i.test(style)) {
        element.setAttribute('style', await rewriteCssUrls(style, chapterDirectory));
      }
    }
    if (title && chapterCounter === 0) {
      const authorLine = authors.length
        ? '<p class="epub-authors">' + authors.map(escapeHtml).join(', ') + '</p>'
        : '';
      chapterHtml.push(
        '<header class="epub-title">' +
          '<p class="epub-book-title">' + escapeHtml(title) + '</p>' +
          authorLine +
          '</header>'
      );
    }
    const coverUrl = coverPath ? resourceUrls.get(coverPath) : '';
    if (coverUrl && chapterCounter === 0) {
      chapterHtml.push(
        '<div class="epub-cover"><img src="' + coverUrl + '" alt="Cover"></div>'
      );
    }
    chapterHtml.push(
      '<section class="epub-chapter" id="chapter-' + spineIndex.get(item.path) + '">' +
        template.innerHTML +
        '</section>'
    );
    chapterCounter++;
  }
  if (!chapterHtml.length) {
    for (const url of objectUrls) URL.revokeObjectURL(url);
    throw new Error('EPUB has no readable chapters');
  }
  const dark = state.theme === 'dark';
  const background = dark ? '#0e1116' : '#ffffff';
  const foreground = dark ? '#e6edf3' : '#1b1f24';
  const css = [
    ':root{color-scheme:' + (dark ? 'dark' : 'light') + '}',
    'html,body{margin:0;padding:0;background:' + background + ';color:' + foreground + ';}',
    'body{padding:28px 34px 80px;font-family:Georgia,"Times New Roman",serif;line-height:1.62;font-size:18px;overflow-wrap:break-word;}',
    '.epub-chapter{max-width:760px;margin:0 auto 2.2em;}',
    '.epub-title{max-width:760px;margin:0 auto 24px;text-align:center;}',
    '.epub-book-title{font-size:28px;font-weight:700;margin:0 0 6px;}',
    '.epub-authors{font-size:14px;opacity:.72;margin:0;}',
    '.epub-cover{max-width:760px;margin:0 auto 28px;text-align:center;}',
    '.epub-cover img{max-width:100%;height:auto;max-height:80vh;}',
    'img,svg{max-width:100%;height:auto;}',
    'table{max-width:100%;border-collapse:collapse;}',
    'pre{white-space:pre-wrap;}',
    'a{color:#2f6feb;}',
    ...cssBlocks,
    ...inlineStyles,
  ].join('\n');
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>' + css + '</style></head><body>' +
    chapterHtml.join('\n') +
    '</body></html>';
  return {
    kind: 'epub',
    status: 'ready',
    html,
    title,
    authors,
    chapters: chapterCounter,
    toc: chapterToc,
    objectUrls,
    resourceUrls,
  };
}

function epubGoToChapter(reader, index) {
  try {
    const doc = reader.frame && reader.frame.contentDocument;
    const target = doc && doc.getElementById('chapter-' + index);
    if (target) target.scrollIntoView({ block: 'start' });
  } catch (error) {
    // The iframe may not be ready yet.
  }
}

function renderEpubViewer(reader) {
  if (reader.frame && reader.frame.isConnected) return;
  dom.preview.replaceChildren();
  const view = document.createElement('div');
  view.className = 'reader-view epub-view';
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';
  const title = document.createElement('span');
  title.className = 'reader-toolbar-title';
  title.textContent = reader.title || state.docName || 'EPUB';
  title.title = title.textContent;
  toolbar.appendChild(title);
  if (reader.authors && reader.authors.length) {
    const authors = document.createElement('span');
    authors.className = 'reader-toolbar-authors';
    authors.textContent = reader.authors.join(', ');
    authors.title = authors.textContent;
    toolbar.appendChild(authors);
  }
  const spacer = document.createElement('span');
  spacer.className = 'reader-toolbar-spacer';
  toolbar.appendChild(spacer);
  if (reader.toc && reader.toc.length) {
    const toc = document.createElement('select');
    toc.className = 'reader-epub-toc i18n-ui';
    toc.setAttribute('aria-label', 'Table of contents');
    toc.title = 'Table of contents';
    for (const entry of reader.toc) {
      const option = document.createElement('option');
      option.value = String(entry.index);
      option.textContent = entry.label;
      toc.appendChild(option);
    }
    toc.value = String(reader.toc[0].index);
    toc.addEventListener('change', () => {
      epubGoToChapter(reader, Number(toc.value));
    });
    toolbar.appendChild(toc);
    reader.tocSelect = toc;
  }
  const frame = document.createElement('iframe');
  frame.className = 'html-preview epub-preview';
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('title', 'EPUB preview');
  view.append(toolbar, frame);
  dom.preview.appendChild(view);
  reader.frame = frame;
  try {
    const doc = frame.contentDocument;
    if (!doc) throw new Error('No EPUB preview document');
    doc.open();
    doc.write(reader.html);
    doc.close();
  } catch (error) {
    frame.srcdoc = reader.html;
  }
}

async function buildPdfReader(bytes) {
  const pdfjsLib = await ensurePdfJs();
  let doc;
  try {
    doc = await pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: ASSET_BASE + 'vendor/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: ASSET_BASE + 'vendor/pdfjs/standard_fonts/',
    }).promise;
  } catch (error) {
    if (error && error.name === 'PasswordException') {
      throw new Error('Password-protected PDFs are not supported');
    }
    throw error;
  }
  const numPages = Number(doc.numPages) || 0;
  if (!numPages) {
    try {
      doc.destroy();
    } catch (error) {
      // Ignore cleanup failures.
    }
    throw new Error('The PDF has no pages');
  }
  const firstPage = await doc.getPage(1);
  const firstViewport = firstPage.getViewport({ scale: 1 });
  let outline = [];
  try {
    const value = await doc.getOutline();
    if (Array.isArray(value)) outline = value;
  } catch (error) {
    outline = [];
  }
  return {
    kind: 'pdf',
    status: 'ready',
    doc,
    numPages,
    firstPageViewport: firstViewport,
    outline,
    pages: [],
    scale: pdfFitScaleForWidth(firstViewport.width),
    fitWidth: true,
    currentPage: 0,
    renderedPages: new Set(),
    renderTasks: new Map(),
    pageRendering: new Map(),
    generation: 0,
    objectUrls: [],
    observer: null,
    scrollHandler: null,
    resizeHandler: null,
    pageLabel: null,
    pageInput: null,
    zoomLabel: null,
    outlinePanel: null,
  };
}

function pdfFitScaleForWidth(pageWidth) {
  const paneWidth = dom.previewPane ? dom.previewPane.clientWidth : 900;
  const available = Math.max(240, paneWidth - 48);
  return Math.max(0.25, Math.min(4, available / Math.max(1, pageWidth)));
}

function pdfUpdateZoomLabel(reader) {
  if (reader && reader.zoomLabel) {
    reader.zoomLabel.textContent = Math.round(reader.scale * 100) + '%';
  }
}

function pdfSetScale(reader, scale, fitWidth) {
  reader.scale = Math.max(0.25, Math.min(5, Number(scale) || 1));
  reader.fitWidth = !!fitWidth;
  reader.generation++;
  for (const task of reader.renderTasks.values()) {
    try {
      task.cancel();
    } catch (error) {
      // Ignore cancellation failures.
    }
  }
  reader.renderTasks.clear();
  reader.pageRendering.clear();
  reader.renderedPages.clear();
  reader.pages.forEach((wrap) => {
    const width = Math.floor(reader.firstPageViewport.width * reader.scale);
    const height = Math.floor(reader.firstPageViewport.height * reader.scale);
    wrap.style.width = width + 'px';
    wrap.style.height = height + 'px';
    const canvas = wrap.querySelector('canvas');
    if (canvas) {
      canvas.width = 1;
      canvas.height = 1;
    }
    const textLayer = wrap.querySelector('.textLayer');
    if (textLayer) textLayer.textContent = '';
  });
  pdfUpdateZoomLabel(reader);
  renderPdfVisiblePages(reader);
  if (state.reader === reader) updateStats();
}

async function pdfResolveDestination(reader, destination) {
  let explicit = destination;
  try {
    if (typeof explicit === 'string') explicit = await reader.doc.getDestination(explicit);
    if (!Array.isArray(explicit)) return 1;
    const reference = explicit[0];
    if (reference && typeof reference === 'object' && typeof reader.doc.getPageIndex === 'function') {
      return (await reader.doc.getPageIndex(reference)) + 1;
    }
    if (typeof reference === 'number') return reference + 1;
  } catch (error) {
    return 1;
  }
  return 1;
}

function scrollToPdfPage(reader, index) {
  const target = reader.pages[index];
  if (!target) return;
  reader.currentPage = index;
  if (reader.pageInput) reader.pageInput.value = String(index + 1);
  target.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function pdfUpdateCurrentPage(reader) {
  if (!reader || !reader.pages || !reader.pages.length) return;
  const pane = dom.previewPane;
  const paneRect = pane.getBoundingClientRect();
  const marker = paneRect.top + 80;
  let current = 0;
  for (let index = 0; index < reader.pages.length; index++) {
    const rect = reader.pages[index].getBoundingClientRect();
    if (rect.top <= marker) current = index;
    else break;
  }
  if (current !== reader.currentPage) {
    reader.currentPage = current;
    if (reader.pageInput && document.activeElement !== reader.pageInput) {
      reader.pageInput.value = String(current + 1);
    }
  }
}

async function renderPdfPage(reader, index) {
  if (!reader || reader.kind !== 'pdf') return;
  if (reader.renderedPages.has(index)) return;
  if (reader.pageRendering.has(index)) return reader.pageRendering.get(index);
  const wrap = reader.pages[index];
  if (!wrap || !wrap.isConnected) return;
  const generation = reader.generation;
  const promise = (async () => {
    let page;
    try {
      page = await reader.doc.getPage(index + 1);
    } catch (error) {
      return;
    }
    if (generation !== reader.generation) return;
    const viewport = page.getViewport({ scale: reader.scale });
    const canvas = wrap.querySelector('canvas');
    if (!canvas) return;
    const outputScale = Math.min(window.devicePixelRatio || 1, 3);
    wrap.style.width = Math.floor(viewport.width) + 'px';
    wrap.style.height = Math.floor(viewport.height) + 'px';
    canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
    canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
    canvas.style.width = viewport.width + 'px';
    canvas.style.height = viewport.height + 'px';
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return;
    const task = page.render({
      canvasContext: context,
      viewport,
      transform:
        outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null,
    });
    reader.renderTasks.set(index, task);
    try {
      await task.promise;
    } catch (error) {
      return;
    } finally {
      if (reader.renderTasks.get(index) === task) reader.renderTasks.delete(index);
    }
    if (generation !== reader.generation) return;
    reader.renderedPages.add(index);
    const textLayer = wrap.querySelector('.textLayer');
    if (textLayer) {
      try {
        const textContent = await page.getTextContent();
        if (generation !== reader.generation) return;
        textLayer.textContent = '';
        textLayer.style.width = viewport.width + 'px';
        textLayer.style.height = viewport.height + 'px';
        textLayer.style.setProperty('--scale-factor', String(viewport.scale));
        const textTask = window.pdfjsLib.renderTextLayer({
          textContentSource: textContent,
          container: textLayer,
          viewport,
          textDivs: [],
        });
        if (textTask && textTask.promise) await textTask.promise;
      } catch (error) {
        // Text selection is an enhancement; the rendered page still works.
      }
    }
  })();
  reader.pageRendering.set(index, promise);
  try {
    await promise;
  } finally {
    if (reader.pageRendering.get(index) === promise) reader.pageRendering.delete(index);
  }
}

function renderPdfVisiblePages(reader) {
  if (!reader || !dom.previewPane || !reader.pages) return Promise.resolve();
  const paneRect = dom.previewPane.getBoundingClientRect();
  const tasks = [];
  for (let index = 0; index < reader.pages.length; index++) {
    const rect = reader.pages[index].getBoundingClientRect();
    if (rect.bottom >= paneRect.top - 700 && rect.top <= paneRect.bottom + 700) {
      tasks.push(renderPdfPage(reader, index));
    }
  }
  return Promise.all(tasks);
}

function buildPdfOutlineList(reader, items) {
  const list = document.createElement('ul');
  list.className = 'pdf-outline-list';
  for (const item of items || []) {
    const entry = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = String((item && item.title) || 'Untitled');
    button.title = button.textContent;
    if (item && item.url) {
      button.addEventListener('click', () => {
        native.send('open-external', { uri: item.url });
      });
    } else {
      button.addEventListener('click', async () => {
        const page = await pdfResolveDestination(reader, item && item.dest);
        scrollToPdfPage(reader, Math.max(0, Math.min(reader.numPages - 1, page - 1)));
      });
    }
    entry.appendChild(button);
    if (item && Array.isArray(item.items) && item.items.length) {
      entry.appendChild(buildPdfOutlineList(reader, item.items));
    }
    list.appendChild(entry);
  }
  return list;
}

function renderPdfViewer(reader) {
  if (reader.container && reader.container.isConnected) return;
  const container = document.createElement('div');
  container.className = 'reader-view pdf-view';
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar pdf-toolbar';
  const title = document.createElement('span');
  title.className = 'reader-toolbar-title';
  title.textContent = state.docName || 'PDF';
  const spacer = document.createElement('span');
  spacer.className = 'reader-toolbar-spacer';
  const prev = readerButton('‹', 'Previous page', () => {
    scrollToPdfPage(reader, Math.max(0, reader.currentPage - 1));
  });
  const pageInput = document.createElement('input');
  pageInput.type = 'number';
  pageInput.min = '1';
  pageInput.max = String(reader.numPages);
  pageInput.value = '1';
  pageInput.className = 'reader-page-input i18n-ui';
  pageInput.setAttribute('aria-label', 'Page number');
  const pageCount = document.createElement('span');
  pageCount.className = 'reader-page-label';
  pageCount.textContent = '/ ' + reader.numPages;
  const next = readerButton('›', 'Next page', () => {
    scrollToPdfPage(reader, Math.min(reader.numPages - 1, reader.currentPage + 1));
  });
  const zoomOut = readerButton('−', 'Zoom out', () => {
    pdfSetScale(reader, reader.scale / 1.2, false);
  });
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'reader-page-label';
  const zoomIn = readerButton('+', 'Zoom in', () => {
    pdfSetScale(reader, reader.scale * 1.2, false);
  });
  const fit = readerButton('Fit width', 'Fit page width', () => {
    pdfSetScale(reader, pdfFitScaleForWidth(reader.firstPageViewport.width), true);
  });
  toolbar.append(title, spacer, prev, pageInput, pageCount, next, zoomOut, zoomLabel, zoomIn, fit);
  let outlinePanel = null;
  if (reader.outline.length) {
    const outlineButton = readerButton('Contents', 'Table of contents', () => {
      if (outlinePanel) outlinePanel.hidden = !outlinePanel.hidden;
    });
    toolbar.appendChild(outlineButton);
    outlinePanel = document.createElement('div');
    outlinePanel.className = 'pdf-outline';
    outlinePanel.hidden = true;
    outlinePanel.appendChild(buildPdfOutlineList(reader, reader.outline));
  }
  const pagesHost = document.createElement('div');
  pagesHost.className = 'pdf-pages';
  reader.pages = [];
  for (let index = 0; index < reader.numPages; index++) {
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page-wrap';
    wrap.dataset.page = String(index + 1);
    wrap.style.width = Math.floor(reader.firstPageViewport.width * reader.scale) + 'px';
    wrap.style.height = Math.floor(reader.firstPageViewport.height * reader.scale) + 'px';
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-page-canvas';
    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';
    wrap.append(canvas, textLayer);
    pagesHost.appendChild(wrap);
    reader.pages.push(wrap);
  }
  container.append(toolbar);
  if (outlinePanel) container.appendChild(outlinePanel);
  container.appendChild(pagesHost);
  dom.preview.replaceChildren(container);
  reader.container = container;
  reader.pageInput = pageInput;
  reader.pageLabel = pageCount;
  reader.zoomLabel = zoomLabel;
  reader.outlinePanel = outlinePanel;
  pdfUpdateZoomLabel(reader);
  const syncPage = () => {
    const value = Math.max(1, Math.min(reader.numPages, Number(pageInput.value) || 1));
    pageInput.value = String(value);
    scrollToPdfPage(reader, value - 1);
  };
  pageInput.addEventListener('change', syncPage);
  pageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      syncPage();
    }
  });
  let scrollFrame = 0;
  reader.scrollHandler = () => {
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      if (state.reader !== reader) return;
      pdfUpdateCurrentPage(reader);
      renderPdfVisiblePages(reader);
    });
  };
  dom.previewPane.addEventListener('scroll', reader.scrollHandler, { passive: true });
  reader.resizeHandler = () => {
    if (state.reader !== reader || !reader.fitWidth) return;
    const nextScale = pdfFitScaleForWidth(reader.firstPageViewport.width);
    if (Math.abs(nextScale - reader.scale) > 0.01) {
      pdfSetScale(reader, nextScale, true);
    }
  };
  window.addEventListener('resize', reader.resizeHandler);
  renderPdfVisiblePages(reader);
}

/* ------------------------------------------------------------------ *
 * In-preview search
 * ------------------------------------------------------------------ */
const PREVIEW_SEARCH_BLOCK_SELECTOR =
  'p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre, table, thead, tbody, tr, td, th, dl, dt, dd, figure, figcaption, section, article, aside, header, footer, main, details, summary, ul, ol';
const PREVIEW_SEARCH_SKIP_SELECTOR =
  'script, style, svg, mark.mdv-find, .katex, .mermaid, .copy-btn, .heading-anchor, .syntax-issues, .mdv-search-ignore, [hidden], [aria-hidden="true"]';

function escapeSearchRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fuzzyPreviewMatch(text, query) {
  const haystack = text.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  let cursor = 0;
  let start = -1;
  let end = -1;
  for (const token of tokens) {
    let position = cursor;
    let first = -1;
    for (let index = 0; index < token.length; index++) {
      const found = haystack.indexOf(token.charAt(index), position);
      if (found < 0) return null;
      if (first < 0) first = found;
      position = found + 1;
    }
    if (start < 0) start = first;
    end = position;
    cursor = position;
  }
  if (start < 0 || end <= start) return null;
  const limit = Math.max(48, query.length * 10);
  if (end - start > limit) return null;
  return { start, end };
}

function previewSearchBlocks() {
  const root = dom.preview;
  const groups = new Map();
  if (!root) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.length) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || parent.closest(PREVIEW_SEARCH_SKIP_SELECTOR)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    const block = (parent && parent.closest(PREVIEW_SEARCH_BLOCK_SELECTOR)) || root;
    let group = groups.get(block);
    if (!group) {
      group = { block, text: '', nodes: [] };
      groups.set(block, group);
    }
    const value = node.nodeValue;
    group.nodes.push({
      node,
      start: group.text.length,
      end: group.text.length + value.length,
    });
    group.text += value;
  }
  return Array.from(groups.values());
}

function previewSearchRange(group, start, end) {
  let startNode = null;
  let startOffset = 0;
  let endNode = null;
  let endOffset = 0;
  for (const item of group.nodes) {
    if (!startNode && start >= item.start && start < item.end) {
      startNode = item.node;
      startOffset = start - item.start;
    }
    if (!endNode && end > item.start && end <= item.end) {
      endNode = item.node;
      endOffset = end - item.start;
    }
    if (startNode && endNode) break;
  }
  if (!startNode || !endNode) return null;
  const range = document.createRange();
  try {
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
  } catch (e) {
    return null;
  }
  return range;
}

function clearPreviewSearchMarks() {
  if (!dom.preview) return;
  const marks = Array.from(dom.preview.querySelectorAll('mark.mdv-find'));
  if (!marks.length) return;
  const parents = new Set();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parents.add(parent);
    mark.replaceWith(...Array.from(mark.childNodes));
  }
  for (const parent of parents) {
    if (parent.isConnected) parent.normalize();
  }
}

function updatePreviewSearchCount() {
  const count = dom.previewSearchCount;
  if (!count) return;
  const search = state.previewSearch;
  count.classList.remove('is-error', 'is-fuzzy');
  if (!search || !search.open) {
    count.textContent = '';
    return;
  }
  if (!search.query || !search.query.trim()) {
    count.textContent = '';
    return;
  }
  const total = search.marks ? search.marks.length : 0;
  if (!total) {
    count.textContent = 'No results';
    count.classList.add('is-error');
    return;
  }
  const active = Math.max(0, Math.min(search.active, total - 1));
  count.textContent =
    active + 1 + ' / ' + total + (search.fuzzy ? ' \u00b7 fuzzy' : '');
  count.classList.toggle('is-fuzzy', !!search.fuzzy);
}

function setPreviewSearchActive(index, scroll) {
  const search = state.previewSearch;
  if (!search || !search.marks || !search.marks.length) return;
  const total = search.marks.length;
  const next = ((index % total) + total) % total;
  search.active = next;
  search.marks.forEach((mark, markIndex) => {
    mark.classList.toggle('is-active', markIndex === next);
  });
  if (scroll !== false) {
    const mark = search.marks[next];
    if (mark && mark.scrollIntoView) {
      mark.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' });
    }
  }
  updatePreviewSearchCount();
}

function navigatePreviewSearch(delta) {
  const search = state.previewSearch;
  if (!search || !search.marks || !search.marks.length) return;
  setPreviewSearchActive(search.active + delta, true);
}

function runPreviewSearch(query, options) {
  const opts = options || {};
  const search =
    state.previewSearch || {
      open: true,
      query: '',
      matches: [],
      marks: [],
      active: -1,
      fuzzy: false,
    };
  state.previewSearch = search;
  search.open = true;
  search.query = String(query == null ? '' : query);
  search.matches = [];
  search.marks = [];
  search.fuzzy = false;
  const previousActive = Number.isInteger(opts.activeIndex)
    ? opts.activeIndex
    : search.active;
  clearPreviewSearchMarks();
  const rawQuery = search.query.trim();
  if (!rawQuery || state.kind !== 'markdown' || !dom.preview) {
    search.active = -1;
    updatePreviewSearchCount();
    return;
  }

  const groups = previewSearchBlocks();
  const matches = [];
  let fuzzy = false;
  let pattern = null;
  try {
    pattern = new RegExp(escapeSearchRegex(rawQuery), 'gi');
  } catch (e) {
    pattern = null;
  }
  if (pattern) {
    groups.forEach((group, groupIndex) => {
      for (const match of group.text.matchAll(pattern)) {
        if (!match[0]) continue;
        matches.push({
          group,
          groupIndex,
          start: match.index,
          end: match.index + match[0].length,
          fuzzy: false,
        });
      }
    });
  }
  if (!matches.length && rawQuery.length >= 2) {
    fuzzy = true;
    groups.forEach((group, groupIndex) => {
      const hit = fuzzyPreviewMatch(group.text, rawQuery);
      if (!hit) return;
      matches.push({
        group,
        groupIndex,
        start: hit.start,
        end: hit.end,
        fuzzy: true,
      });
    });
    if (!matches.length) fuzzy = false;
  }

  const entries = [];
  for (const match of matches) {
    const range = previewSearchRange(match.group, match.start, match.end);
    if (range) entries.push(Object.assign({}, match, { range }));
  }
  // Work backwards so wrapping later matches cannot invalidate earlier ranges.
  entries.sort(
    (left, right) => right.groupIndex - left.groupIndex || right.start - left.start
  );
  for (const entry of entries) {
    const mark = document.createElement('mark');
    mark.className = 'mdv-find' + (entry.fuzzy ? ' is-fuzzy' : '');
    try {
      mark.appendChild(entry.range.extractContents());
      entry.range.insertNode(mark);
    } catch (e) {
      // Some ranges cross elements that cannot be wrapped; skip them.
    }
  }
  const marks = Array.from(dom.preview.querySelectorAll('mark.mdv-find'));
  search.marks = marks;
  search.fuzzy = fuzzy;
  if (!marks.length) {
    search.active = -1;
    updatePreviewSearchCount();
    return;
  }
  let active = opts.keepActive ? previousActive : 0;
  active = Number.isFinite(active) ? Math.max(0, active) : 0;
  active = Math.min(active, marks.length - 1);
  search.active = active;
  setPreviewSearchActive(active, opts.scroll !== false);
}

function refreshPreviewSearch(preserveActive) {
  const search = state.previewSearch;
  if (!search || !search.open) return;
  runPreviewSearch(search.query, {
    keepActive: preserveActive === true,
    activeIndex: search.active,
    scroll: false,
  });
}

function openPreviewSearch() {
  if (!state.hasDoc || state.kind !== 'markdown') {
    showToast('Preview search is available for Markdown documents', '');
    return;
  }
  if (state.editorSearch && state.editorSearch.open) closeEditorSearch();
  state.focusPane = 'preview';
  if (state.mode === 'edit') {
    applyMode('split', { persist: false });
  }
  const wasOpen = !!(state.previewSearch && state.previewSearch.open);
  if (!state.previewSearch) {
    state.previewSearch = {
      open: true,
      query: '',
      matches: [],
      marks: [],
      active: -1,
      fuzzy: false,
    };
  }
  state.previewSearch.open = true;
  if (dom.previewSearch) dom.previewSearch.hidden = false;
  if (dom.previewSearchInput) {
    dom.previewSearchInput.focus();
    dom.previewSearchInput.select();
  }
  if (!wasOpen && state.previewSearch.query.trim()) {
    runPreviewSearch(state.previewSearch.query, { scroll: true });
  } else if (!state.previewSearch.query.trim()) {
    updatePreviewSearchCount();
  }
}

function closePreviewSearch() {
  if (state.previewSearchTimer) {
    clearTimeout(state.previewSearchTimer);
    state.previewSearchTimer = null;
  }
  if (state.previewSearch) {
    state.previewSearch.open = false;
    state.previewSearch.marks = [];
    state.previewSearch.active = -1;
  }
  if (dom.previewSearch) dom.previewSearch.hidden = true;
  clearPreviewSearchMarks();
  updatePreviewSearchCount();
  if (
    dom.previewPane &&
    dom.previewSearch &&
    document.activeElement &&
    dom.previewSearch.contains(document.activeElement)
  ) {
    dom.previewPane.focus({ preventScroll: true });
  }
}

function setupPreviewSearch() {
  if (dom.previewSearchInput) {
    dom.previewSearchInput.addEventListener('input', () => {
      if (!state.previewSearch) {
        state.previewSearch = {
          open: true,
          query: '',
          matches: [],
          marks: [],
          active: -1,
          fuzzy: false,
        };
      }
      state.previewSearch.open = true;
      if (dom.previewSearch) dom.previewSearch.hidden = false;
      const query = dom.previewSearchInput.value;
      if (state.previewSearchTimer) clearTimeout(state.previewSearchTimer);
      state.previewSearchTimer = setTimeout(() => {
        state.previewSearchTimer = null;
        if (!state.previewSearch || !state.previewSearch.open) return;
        runPreviewSearch(query, { scroll: true });
      }, 120);
    });
    dom.previewSearchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePreviewSearch();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        navigatePreviewSearch(event.shiftKey ? -1 : 1);
      }
    });
  }
  if (dom.previewSearchPrev) {
    dom.previewSearchPrev.addEventListener('click', () => navigatePreviewSearch(-1));
  }
  if (dom.previewSearchNext) {
    dom.previewSearchNext.addEventListener('click', () => navigatePreviewSearch(1));
  }
  if (dom.previewSearchClose) {
    dom.previewSearchClose.addEventListener('click', closePreviewSearch);
  }
}

/* ------------------------------------------------------------------ *
 * Raw-text (editor) search
 * ------------------------------------------------------------------ */
function editorSearchAvailable() {
  return !!(
    state.hasDoc &&
    editor &&
    state.mode !== 'preview' &&
    !isCodeViewKind(state.kind) &&
    state.kind !== 'binary'
  );
}

function newEditorSearchState() {
  return {
    open: true,
    query: '',
    matches: [],
    marks: [],
    activeMark: null,
    active: -1,
    fuzzy: false,
    usedRegex: false,
    regexMode: false,
    error: false,
  };
}

function compileEditorRegex(source, flags) {
  let normalized = String(flags || '').toLowerCase().replace(/[^gimsu]/g, '');
  if (normalized.indexOf('g') === -1) normalized += 'g';
  // Find behaves like the preview bar: matching is case-insensitive by default.
  if (normalized.indexOf('i') === -1) normalized += 'i';
  let pattern = String(source == null ? '' : source);
  // Be forgiving with PCRE-style inline case-insensitivity.
  if (pattern.indexOf('(?i)') === 0) pattern = pattern.slice(4);
  try {
    return new RegExp(pattern, normalized);
  } catch (e) {
    return null;
  }
}

function parseEditorSearchQuery(raw, forceRegex) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { regexLike: false, regex: null, empty: true };
  if (forceRegex) {
    return { regexLike: true, regex: compileEditorRegex(text, '') };
  }
  if (text.charAt(0) === '/') {
    const end = text.lastIndexOf('/');
    if (end > 0) {
      return {
        regexLike: true,
        regex: compileEditorRegex(text.slice(1, end), text.slice(end + 1)),
      };
    }
    // An unfinished leading slash still searches as a regex while typing.
    return { regexLike: true, regex: compileEditorRegex(text.slice(1), '') };
  }
  const prefix = /^(?:re|regex):/i.exec(text);
  if (prefix) {
    let body = text.slice(prefix[0].length);
    let flags = '';
    if (body.length >= 2 && body.charAt(0) === '/') {
      const end = body.lastIndexOf('/');
      if (end > 0) {
        flags = body.slice(end + 1);
        body = body.slice(1, end);
      }
    }
    return { regexLike: true, regex: compileEditorRegex(body, flags) };
  }
  return { regexLike: false, regex: null };
}

function clearEditorSearchMarks() {
  const search = state.editorSearch;
  if (!search) return;
  if (search.activeMark) {
    search.activeMark.clear();
    search.activeMark = null;
  }
  if (search.marks && search.marks.length) {
    for (const mark of search.marks) mark.clear();
    search.marks = [];
  }
}

function updateEditorSearchCount() {
  const count = dom.editorSearchCount;
  if (!count) return;
  const search = state.editorSearch;
  count.classList.remove('is-error', 'is-fuzzy', 'is-regex');
  if (!search || !search.open || !search.query.trim()) {
    count.textContent = '';
    return;
  }
  if (search.error) {
    count.textContent = 'Invalid regex';
    count.classList.add('is-error');
    return;
  }
  const total = search.matches ? search.matches.length : 0;
  if (!total) {
    count.textContent = 'No results';
    count.classList.add('is-error');
    return;
  }
  const active = Math.max(0, Math.min(search.active, total - 1));
  count.textContent = active + 1 + ' / ' + total;
  if (search.fuzzy) {
    count.textContent += ' \u00b7 fuzzy';
    count.classList.add('is-fuzzy');
  } else if (search.usedRegex) {
    count.textContent += ' \u00b7 regex';
    count.classList.add('is-regex');
  }
}

function setEditorSearchActive(index, scroll, select) {
  const search = state.editorSearch;
  if (!search || !search.matches || !search.matches.length || !editor) return;
  const total = search.matches.length;
  const next = ((index % total) + total) % total;
  search.active = next;
  if (search.activeMark) {
    search.activeMark.clear();
    search.activeMark = null;
  }
  const match = search.matches[next];
  if (match) {
    search.activeMark = editor.markText(match.from, match.to, {
      className: 'cm-find-match cm-find-active',
    });
  }
  if (select !== false && match) {
    editor.setSelection(match.from, match.to);
  }
  if (scroll !== false && match) {
    editor.scrollIntoView({ from: match.from, to: match.to }, 40);
  }
  updateEditorSearchCount();
}

function navigateEditorSearch(delta) {
  const search = state.editorSearch;
  if (!search || !search.matches || !search.matches.length) return;
  setEditorSearchActive(search.active + delta, true, true);
}

function firstEditorMatchAtOrAfterCursor(matches) {
  if (!editor || !matches.length) return 0;
  const cursor = editor.getCursor('from');
  const index = matches.findIndex(
    (match) => CodeMirror.cmpPos(match.from, cursor) >= 0
  );
  return index < 0 ? 0 : index;
}

function runEditorSearch(query, options) {
  const opts = options || {};
  const search = state.editorSearch || newEditorSearchState();
  state.editorSearch = search;
  search.open = true;
  search.query = String(query == null ? '' : query);
  const previousActive = Number.isInteger(opts.activeIndex)
    ? opts.activeIndex
    : search.active;
  clearEditorSearchMarks();
  search.matches = [];
  search.fuzzy = false;
  search.usedRegex = false;
  search.error = false;
  const rawQuery = search.query.trim();
  if (!rawQuery || !editorSearchAvailable()) {
    search.active = -1;
    updateEditorSearchCount();
    return;
  }

  const parsed = parseEditorSearchQuery(rawQuery, search.regexMode === true);
  const text = editor.getValue();
  const matches = [];
  let fuzzy = false;

  if (parsed.regexLike) {
    search.usedRegex = true;
    if (!parsed.regex) {
      search.error = true;
      search.active = -1;
      updateEditorSearchCount();
      return;
    }
    for (const match of text.matchAll(parsed.regex)) {
      if (!match[0]) continue;
      matches.push({
        from: editor.posFromIndex(match.index),
        to: editor.posFromIndex(match.index + match[0].length),
        fuzzy: false,
      });
    }
  } else {
    const pattern = compileEditorRegex(escapeSearchRegex(rawQuery), '');
    if (pattern) {
      for (const match of text.matchAll(pattern)) {
        if (!match[0]) continue;
        matches.push({
          from: editor.posFromIndex(match.index),
          to: editor.posFromIndex(match.index + match[0].length),
          fuzzy: false,
        });
      }
    }
    if (!matches.length && rawQuery.length >= 2) {
      fuzzy = true;
      for (let line = 0; line < editor.lineCount(); line++) {
        const hit = fuzzyPreviewMatch(editor.getLine(line), rawQuery);
        if (!hit) continue;
        matches.push({
          from: { line, ch: hit.start },
          to: { line, ch: hit.end },
          fuzzy: true,
        });
      }
      if (!matches.length) fuzzy = false;
    }
  }

  if (!matches.length) {
    search.active = -1;
    search.fuzzy = false;
    updateEditorSearchCount();
    return;
  }

  search.matches = matches;
  search.fuzzy = fuzzy;
  search.marks = matches.map((match) =>
    editor.markText(match.from, match.to, {
      className: 'cm-find-match' + (match.fuzzy ? ' is-fuzzy' : ''),
    })
  );

  let active;
  if (opts.keepActive && Number.isFinite(previousActive) && previousActive >= 0) {
    active = previousActive;
  } else if (Number.isInteger(opts.activeIndex) && opts.activeIndex >= 0) {
    active = opts.activeIndex;
  } else {
    active = firstEditorMatchAtOrAfterCursor(matches);
  }
  active = Math.max(0, Math.min(active, matches.length - 1));
  setEditorSearchActive(active, opts.scroll !== false, opts.select !== false);
}

function refreshEditorSearch(preserveActive) {
  const search = state.editorSearch;
  if (!search || !search.open) return;
  runEditorSearch(search.query, {
    keepActive: preserveActive === true,
    activeIndex: search.active,
    scroll: false,
    select: false,
  });
}

function scheduleEditorSearchRefresh() {
  if (state.editorSearchRefreshTimer) {
    clearTimeout(state.editorSearchRefreshTimer);
  }
  state.editorSearchRefreshTimer = setTimeout(() => {
    state.editorSearchRefreshTimer = null;
    refreshEditorSearch(true);
  }, 140);
}

function syncEditorSearchModeButton() {
  if (!dom.editorSearchRegex) return;
  const regexMode = !!(state.editorSearch && state.editorSearch.regexMode);
  dom.editorSearchRegex.classList.toggle('is-active', regexMode);
  dom.editorSearchRegex.setAttribute('aria-pressed', String(regexMode));
}

function openEditorSearch() {
  if (!editorSearchAvailable()) {
    showToast('Text search is not available in this view', '');
    return;
  }
  if (state.previewSearch && state.previewSearch.open) closePreviewSearch();
  const wasOpen = !!(state.editorSearch && state.editorSearch.open);
  if (!state.editorSearch) state.editorSearch = newEditorSearchState();
  state.editorSearch.open = true;
  state.focusPane = 'editor';
  syncEditorSearchModeButton();
  if (dom.editorSearch) dom.editorSearch.hidden = false;
  if (dom.editorSearchInput) {
    dom.editorSearchInput.focus();
    dom.editorSearchInput.select();
  }
  if (!wasOpen && state.editorSearch.query.trim()) {
    runEditorSearch(state.editorSearch.query, { scroll: true, select: true });
  } else if (!state.editorSearch.query.trim()) {
    updateEditorSearchCount();
  }
}

function closeEditorSearch() {
  if (state.editorSearchTimer) {
    clearTimeout(state.editorSearchTimer);
    state.editorSearchTimer = null;
  }
  if (state.editorSearchRefreshTimer) {
    clearTimeout(state.editorSearchRefreshTimer);
    state.editorSearchRefreshTimer = null;
  }
  if (state.editorSearch) {
    state.editorSearch.open = false;
    state.editorSearch.active = -1;
  }
  clearEditorSearchMarks();
  if (dom.editorSearch) dom.editorSearch.hidden = true;
  updateEditorSearchCount();
  if (
    dom.editorSearch &&
    document.activeElement &&
    dom.editorSearch.contains(document.activeElement) &&
    editor
  ) {
    editor.focus();
  }
}

function setupEditorSearch() {
  if (dom.editorSearchInput) {
    dom.editorSearchInput.addEventListener('input', () => {
      if (!state.editorSearch) state.editorSearch = newEditorSearchState();
      state.editorSearch.open = true;
      if (dom.editorSearch) dom.editorSearch.hidden = false;
      const query = dom.editorSearchInput.value;
      if (state.editorSearchTimer) clearTimeout(state.editorSearchTimer);
      state.editorSearchTimer = setTimeout(() => {
        state.editorSearchTimer = null;
        if (!state.editorSearch || !state.editorSearch.open) return;
        runEditorSearch(query, { scroll: true, select: true });
      }, 120);
    });
    dom.editorSearchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeEditorSearch();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        navigateEditorSearch(event.shiftKey ? -1 : 1);
      }
    });
  }
  if (dom.editorSearchRegex) {
    dom.editorSearchRegex.addEventListener('click', () => {
      if (!state.editorSearch) state.editorSearch = newEditorSearchState();
      state.editorSearch.regexMode = !state.editorSearch.regexMode;
      syncEditorSearchModeButton();
      if (dom.editorSearchInput && dom.editorSearchInput.value.trim()) {
        runEditorSearch(dom.editorSearchInput.value, { scroll: true, select: true });
      } else {
        updateEditorSearchCount();
      }
      if (dom.editorSearchInput) dom.editorSearchInput.focus();
    });
  }
  if (dom.editorSearchPrev) {
    dom.editorSearchPrev.addEventListener('click', () => navigateEditorSearch(-1));
  }
  if (dom.editorSearchNext) {
    dom.editorSearchNext.addEventListener('click', () => navigateEditorSearch(1));
  }
  if (dom.editorSearchClose) {
    dom.editorSearchClose.addEventListener('click', closeEditorSearch);
  }

  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('#editor-search') || target.closest('#editor-pane')) {
      state.focusPane = 'editor';
    } else if (target.closest('#preview-search') || target.closest('#preview-pane')) {
      state.focusPane = 'preview';
    }
  });
  if (dom.editorSearch) {
    dom.editorSearch.addEventListener(
      'pointerdown',
      () => { state.focusPane = 'editor'; },
      true
    );
  }
  if (dom.previewSearch) {
    dom.previewSearch.addEventListener(
      'pointerdown',
      () => { state.focusPane = 'preview'; },
      true
    );
  }
  if (dom.editorPane) {
    dom.editorPane.addEventListener(
      'pointerdown',
      () => { state.focusPane = 'editor'; },
      true
    );
  }
  if (dom.previewPane) {
    dom.previewPane.addEventListener(
      'pointerdown',
      () => { state.focusPane = 'preview'; },
      true
    );
  }
}

function findShortcutTarget() {
  if (state.mode === 'edit') return 'editor';
  if (state.mode === 'preview') return 'preview';
  // Split view: follow the last pane or find bar the user clicked or focused.
  return state.focusPane === 'preview' && state.kind === 'markdown'
    ? 'preview'
    : 'editor';
}

/* ------------------------------------------------------------------ *
 * Image documents
 * ------------------------------------------------------------------ */
function imageFromPayload(value) {
  if (!value || typeof value !== 'object' || !value.src) return null;
  return {
    src: String(value.src),
    format: value.format ? String(value.format) : 'Image',
    mime: value.mime ? String(value.mime) : '',
    binary: value.binary !== false,
    fileSize: Number(value.fileSize) || 0,
    version: value.version == null ? '' : String(value.version),
  };
}

function imageDisplaySrc(image) {
  if (!image) return '';
  if (!image.version) return image.src;
  const separator = image.src.includes('?') ? '&' : '?';
  return image.src + separator + 'v=' + encodeURIComponent(image.version);
}

// The hex view normally lives in the preview pane. For image documents it
// belongs on the source side of Edit / Split, while the image is the preview.
function binaryViewHost() {
  if (state.kind === 'binary' && state.image && dom.binaryEditor) {
    return dom.binaryEditor;
  }
  return dom.preview;
}

let imageView = null;

function imageViewElement() {
  if (imageView) return imageView;
  const view = document.createElement('div');
  view.className = 'image-document-view';
  const img = document.createElement('img');
  img.className = 'image-document-img';
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  const error = document.createElement('p');
  error.className = 'image-error';
  error.hidden = true;
  view.append(img, error);
  imageView = { view, img, error };

  img.addEventListener('load', () => {
    if (!state.image || img.dataset.key !== imageDisplaySrc(state.image)) return;
    state.imageSize = { width: img.naturalWidth, height: img.naturalHeight };
    state.imageError = '';
    img.hidden = false;
    error.hidden = true;
    error.textContent = '';
    updateStats();
  });
  img.addEventListener('error', () => {
    if (!state.image || img.dataset.key !== imageDisplaySrc(state.image)) return;
    state.imageSize = null;
    state.imageError = 'Could not display this image';
    img.hidden = true;
    error.hidden = false;
    error.textContent =
      'This ' +
      state.image.format +
      ' image could not be displayed. Switch to Edit to view the ' +
      (state.kind === 'binary' ? 'hex bytes' : 'source') +
      '.';
    updateStats();
  });
  return imageView;
}

function renderImagePreview() {
  if (!state.image) return;
  const { view, img, error } = imageViewElement();
  if (dom.preview.firstElementChild !== view) dom.preview.replaceChildren(view);
  const src = imageDisplaySrc(state.image);
  if (img.dataset.key !== src) {
    img.dataset.key = src;
    img.hidden = false;
    error.hidden = true;
    error.textContent = '';
    state.imageError = '';
    state.imageSize = null;
    img.src = src;
  }
  img.alt = state.image.format + ' image' + (state.docName ? ': ' + state.docName : '');
  if (img.complete && img.naturalWidth) {
    state.imageSize = { width: img.naturalWidth, height: img.naturalHeight };
  }
  updateStats();
}

function updateImageStatus() {
  if (!state.image) return;
  dom.statusRead.textContent = state.image.format;
  if (state.mode === 'edit') return;
  const dimensions = state.imageSize
    ? formatCount(state.imageSize.width) + ' × ' + formatCount(state.imageSize.height)
    : '';
  const size = state.image.fileSize ? formatByteSize(state.image.fileSize) : '';
  const stats = [dimensions, size].filter(Boolean).join(' · ');
  dom.statusStats.textContent = stats;
}

function setupImageControls() {
  if (dom.previewPane) {
    dom.previewPane.addEventListener('keydown', (event) => {
      if (!state.image || state.mode === 'edit') return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!state.imageError && imageView && imageView.img) openViewer(imageView.img);
    });
  }
}

/* ------------------------------------------------------------------ *
 * Stats / dirty state
 * ------------------------------------------------------------------ */
let statsTimer = null;
function scheduleStatsUpdate(delay) {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(updateStats, delay == null ? 320 : delay);
}
function updateStats() {
  syncDocTypeControl();
  updateStatsBase();
  updateImageStatus();
}

function updateStatsBase() {
  if (!editor) return;
  if (state.kind === 'binary') {
    const bin = state.binary;
    if (bin && state.binaryDom) {
      const metrics = binaryMetrics(bin, state.binaryDom.scroll);
      const digits = binaryOffsetDigits(bin);
      dom.statusStats.textContent =
        '0x' +
        binaryFormatOffset(metrics.topByte, digits) +
        ' \u2013 0x' +
        binaryFormatOffset(metrics.endByte, digits) +
        ' \u00b7 ' +
        formatByteSize(bin.fileSize);
      dom.statusRead.textContent = 'Binary';
    } else if (bin) {
      dom.statusStats.textContent = formatByteSize(bin.fileSize);
      dom.statusRead.textContent = 'Binary';
    } else {
      dom.statusStats.textContent = '';
      dom.statusRead.textContent = 'Binary';
    }
    return;
  }
  if (isReaderKind(state.kind)) {
    const reader = state.reader;
    const label =
      state.kind === 'pdf' ? 'PDF' : state.kind === 'epub' ? 'EPUB' : 'CBZ';
    dom.statusRead.textContent = label;
    if (!reader || reader.status === 'loading') {
      dom.statusStats.textContent = 'Loading…';
    } else if (reader.status === 'error') {
      dom.statusStats.textContent = 'Could not open';
    } else if (state.kind === 'pdf') {
      dom.statusStats.textContent =
        formatCount(reader.numPages) +
        (reader.numPages === 1 ? ' page' : ' pages') +
        ' · ' +
        Math.round(reader.scale * 100) +
        '%';
    } else if (state.kind === 'epub') {
      dom.statusStats.textContent =
        formatCount(reader.chapters || 0) +
        ((reader.chapters || 0) === 1 ? ' chapter' : ' chapters');
    } else {
      dom.statusStats.textContent =
        formatCount(reader.pages.length) +
        (reader.pages.length === 1 ? ' page' : ' pages');
    }
    return;
  }
  if (state.kind === 'html') {
    const text = currentText();
    const trimmed = text.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const lines = codeLineCount(text);
    dom.statusStats.textContent =
      formatCount(words) +
      (words === 1 ? ' word' : ' words') +
      ' \u00b7 ' +
      formatCount(lines) +
      (lines === 1 ? ' line' : ' lines');
    dom.statusRead.textContent = 'HTML';
    return;
  }
  if (isCodeViewKind(state.kind)) {
    const text = currentText();
    const trimmed = text.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const lines = codeLineCount(text);
    dom.statusStats.textContent =
      formatCount(words) +
      (words === 1 ? ' word' : ' words') +
      ' · ' +
      formatCount(lines) +
      (lines === 1 ? ' line' : ' lines');
    dom.statusRead.textContent = state.kind === 'text' ? 'Plain text' : '';
    return;
  }
  if (state.kind === 'dot') {
    if (dotCurrent && dotCurrent.graph) {
      const nodes = dotCurrent.graph.nodes.length;
      const edges = dotCurrent.graph.edges.length;
      dom.statusStats.textContent =
        formatCount(nodes) +
        (nodes === 1 ? ' node' : ' nodes') +
        ' · ' +
        formatCount(edges) +
        (edges === 1 ? ' edge' : ' edges');
      dom.statusRead.textContent = 'DOT · ' + dotLayoutShortLabel();
    } else {
      const lines = editor.lineCount();
      dom.statusStats.textContent =
        formatCount(lines) + (lines === 1 ? ' line' : ' lines');
      dom.statusRead.textContent = 'DOT';
    }
    return;
  }
  if (state.kind === 'todo') {
    const stats = todoSummary(parseTodoSource(editor.getValue()));
    let counts = formatCount(stats.open) + ' open · ' + formatCount(stats.done) + ' done';
    if (stats.overdue) counts += ' · ' + formatCount(stats.overdue) + ' overdue';
    else if (stats.dueToday) counts += ' · ' + formatCount(stats.dueToday) + ' due today';
    dom.statusStats.textContent = counts;
    dom.statusRead.textContent = 'Todo.txt';
    return;
  }
  if (state.kind === 'csv') {
    const stats = state.csvStats;
    const type = isTsvDocument() ? 'TSV' : 'CSV';
    if (stats) {
      const totalRows = stats.rows;
      const visibleRows =
        typeof stats.filteredRows === 'number' ? stats.filteredRows : totalRows;
      const rowText =
        visibleRows === totalRows
          ? formatCount(totalRows) + (totalRows === 1 ? ' row' : ' rows')
          : formatCount(visibleRows) +
            ' of ' +
            formatCount(totalRows) +
            (totalRows === 1 ? ' row' : ' rows');
      dom.statusStats.textContent =
        rowText +
        ' · ' + formatCount(stats.cols) + (stats.cols === 1 ? ' column' : ' columns');
      dom.statusRead.textContent =
        type +
        ' · ' +
        delimiterName(stats.delimiter) +
        (visibleRows === totalRows ? '' : ' · filtered');
    } else {
      dom.statusStats.textContent = type;
      dom.statusRead.textContent = type;
    }
    return;
  }
  const text = editor.getValue();
  const trimmed = text.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const lines = editor.lineCount();
  dom.statusStats.textContent =
    formatCount(words) + (words === 1 ? ' word' : ' words') +
    ' · ' + formatCount(lines) + (lines === 1 ? ' line' : ' lines');

  let reading = '';
  if (words > 0) reading = Math.max(1, Math.round(words / 220)) + ' min read';
  dom.statusRead.textContent = reading || 'Markdown';
}

// The code view uses the bundled highlight.js build. Everything is local:
// no runtime download and no external syntax service.
const HLJS_LANGUAGES = {
  'application/json': 'json',
  'text/javascript': 'javascript',
  'text/jsx': 'javascript',
  'application/typescript': 'typescript',
  'text/html': 'xml',
  'application/xml': 'xml',
  'text/css': 'css',
  'text/x-python': 'python',
  'text/x-rustsrc': 'rust',
  'text/x-go': 'go',
  'text/x-csrc': 'c',
  'text/x-c++src': 'cpp',
  'text/x-objectivec': 'objectivec',
  'text/x-csharp': 'csharp',
  'text/x-java': 'java',
  'text/x-kotlin': 'kotlin',
  'text/x-scala': 'scala',
  'text/x-swift': 'swift',
  'application/x-httpd-php': 'php',
  'text/x-ruby': 'ruby',
  'text/x-perl': 'perl',
  'text/x-lua': 'lua',
  'text/x-sh': 'bash',
  'text/x-powershell': 'powershell',
  'text/x-groovy': 'groovy',
  'text/x-sql': 'sql',
  'text/x-dart': 'dart',
  'text/x-elixir': 'elixir',
  'text/x-erlang': 'erlang',
  'text/x-haskell': 'haskell',
  'text/x-clojure': 'clojure',
  'text/x-fsharp': 'fsharp',
  'text/x-ocaml': 'ocaml',
  'text/x-julia': 'julia',
  'text/x-rsrc': 'r',
  'text/x-matlab': 'matlab',
  'text/x-fortran': 'fortran',
  'text/x-delphi': 'delphi',
  'text/x-vbnet': 'vbnet',
  'text/x-nim': 'nim',
  'text/x-d': 'd',
  'text/x-x86asm': 'x86asm',
  'text/x-armasm': 'armasm',
  'text/x-wasm': 'wasm',
  'text/x-yaml': 'yaml',
  'text/x-toml': 'ini',
  'text/x-properties': 'ini',
  'text/x-diff': 'diff',
  'text/x-makefile': 'makefile',
  'text/x-cmake': 'cmake',
  'text/x-gradle': 'gradle',
  'text/x-dockerfile': 'dockerfile',
  'application/graphql': 'graphql',
  'text/x-protobuf': 'protobuf',
  'text/x-nix': 'nix',
  'text/markdown': 'markdown',
  text: null,
};

function hljsLanguageFor(language) {
  return Object.prototype.hasOwnProperty.call(HLJS_LANGUAGES, language)
    ? HLJS_LANGUAGES[language]
    : null;
}

const CODE_LANGUAGE_OPTIONS = [
  'text',
  'application/json',
  'text/javascript',
  'text/jsx',
  'application/typescript',
  'text/html',
  'application/xml',
  'text/css',
  'text/x-python',
  'text/x-rustsrc',
  'text/x-go',
  'text/x-csrc',
  'text/x-c++src',
  'text/x-objectivec',
  'text/x-csharp',
  'text/x-java',
  'text/x-kotlin',
  'text/x-scala',
  'text/x-swift',
  'application/x-httpd-php',
  'text/x-ruby',
  'text/x-perl',
  'text/x-lua',
  'text/x-sh',
  'text/x-powershell',
  'text/x-groovy',
  'text/x-sql',
  'text/x-dart',
  'text/x-elixir',
  'text/x-erlang',
  'text/x-haskell',
  'text/x-clojure',
  'text/x-fsharp',
  'text/x-ocaml',
  'text/x-julia',
  'text/x-rsrc',
  'text/x-matlab',
  'text/x-fortran',
  'text/x-delphi',
  'text/x-vbnet',
  'text/x-nim',
  'text/x-d',
  'text/x-x86asm',
  'text/x-armasm',
  'text/x-wasm',
  'text/x-yaml',
  'text/x-toml',
  'text/x-properties',
  'text/x-diff',
  'text/x-makefile',
  'text/x-cmake',
  'text/x-gradle',
  'text/x-dockerfile',
  'application/graphql',
  'text/x-protobuf',
  'text/x-nix',
];

let codeHighlighterPromise = null;
let codeHighlightTimer = null;

async function ensureCodeHighlighter() {
  if (!codeHighlighterPromise) {
    codeHighlighterPromise = ensureHljs()
      .catch(() => {
        // Plain text remains usable without the highlighter.
      })
      .then(() => {
        renderCodeHighlight();
      });
  }
  return codeHighlighterPromise;
}

let documentLoadToken = 0;

function showDocumentLoading() {
  documentLoadToken++;
  const load = { token: documentLoadToken, started: performance.now() };
  if (dom.docLoading) {
    dom.docLoading.classList.remove('is-fading');
    dom.docLoading.hidden = false;
    // Force the opaque cover to exist before the body classes and content
    // change, so the intermediate empty/editor states are never painted.
    void dom.docLoading.offsetWidth;
  }
  return load;
}

function hideDocumentLoading(load) {
  if (!load || load.token !== documentLoadToken || !dom.docLoading) return;
  const elapsed = performance.now() - load.started;
  const wait = Math.max(0, 120 - elapsed);
  setTimeout(() => {
    if (load.token !== documentLoadToken || !dom.docLoading) return;
    dom.docLoading.classList.add('is-fading');
    setTimeout(() => {
      if (load.token !== documentLoadToken || !dom.docLoading) return;
      dom.docLoading.hidden = true;
      dom.docLoading.classList.remove('is-fading');
    }, 130);
  }, wait);
}

function completePendingDocumentLoad(load) {
  if (!load || state.pendingDocLoad !== load) return;
  state.pendingDocLoad = null;
  hideDocumentLoading(load);
}

function finishPendingDocumentLoad() {
  const load = state.pendingDocLoad;
  if (!load) return;
  window.requestAnimationFrame(() => completePendingDocumentLoad(load));
}

function finishPendingImageLoad(load) {
  if (!load || state.pendingDocLoad !== load) return;
  const img = imageView && imageView.img;
  if (!img || img.complete) {
    finishPendingDocumentLoad();
    return;
  }
  const done = () => {
    img.removeEventListener('load', done);
    img.removeEventListener('error', done);
    finishPendingDocumentLoad();
  };
  img.addEventListener('load', done);
  img.addEventListener('error', done);
}

function codeText() {
  return isCodeViewKind(state.kind) && dom.codeInput ? dom.codeInput.value : '';
}

function currentText() {
  return isCodeViewKind(state.kind) ? codeText() : (editor ? editor.getValue() : '');
}

function codeLineCount(text) {
  return text ? text.split('\n').length : 1;
}

function codeCursorFromInput() {
  const input = dom.codeInput;
  if (!input) return { line: 0, ch: 0 };
  const before = input.value.slice(0, input.selectionStart);
  const line = (before.match(/\n/g) || []).length;
  const lastBreak = before.lastIndexOf('\n');
  return { line, ch: before.length - lastBreak - 1 };
}

let codeMeasureContext = null;
let codeCaretMirror = null;
let codeCaretFrame = null;

function measureCodeText(text, style) {
  if (!text) return 0;
  if (!codeMeasureContext) {
    codeMeasureContext = document.createElement('canvas').getContext('2d');
  }
  if (!codeMeasureContext) return 0;
  codeMeasureContext.font =
    style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  let width = 0;
  const parts = text.split('\t');
  for (let index = 0; index < parts.length; index++) {
    width += codeMeasureContext.measureText(parts[index]).width;
    if (index < parts.length - 1) {
      const space = codeMeasureContext.measureText(' ').width || 1;
      const stop = space * 4;
      width += stop - (width % stop || 0);
    }
  }
  return width;
}

function codeCaretMirrorElement() {
  if (codeCaretMirror && codeCaretMirror.isConnected) return codeCaretMirror;
  const surface = dom.codeInput ? dom.codeInput.parentElement : null;
  if (!surface) return null;
  codeCaretMirror = document.createElement('div');
  codeCaretMirror.className = 'code-caret-mirror';
  codeCaretMirror.setAttribute('aria-hidden', 'true');
  surface.appendChild(codeCaretMirror);
  return codeCaretMirror;
}

// Caret rectangle in viewport coordinates. Wrapped lines are measured with a
// hidden mirror of the textarea; unwrapped lines need only the line index.
function codeCaretBox() {
  const input = dom.codeInput;
  if (!input || !dom.codeHighlight) return null;
  const style = getComputedStyle(input);
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.62;
  const direction = input.selectionDirection;
  const offset =
    direction === 'backward'
      ? input.selectionStart
      : direction === 'forward'
        ? input.selectionEnd
        : input.selectionStart;
  const before = input.value.slice(0, offset);
  const line = (before.match(/\n/g) || []).length;
  const prefix = before.slice(before.lastIndexOf('\n') + 1);

  if (state.codeWrap) {
    const mirror = codeCaretMirrorElement();
    if (!mirror) return null;
    mirror.style.width = input.clientWidth + 'px';
    mirror.textContent = before;
    const marker = document.createElement('span');
    marker.className = 'code-caret-marker';
    marker.textContent = '\u200b';
    mirror.appendChild(marker);
    const markerRect = marker.getBoundingClientRect();
    const rect = {
      left: markerRect.left,
      right: markerRect.left,
      top: markerRect.top,
      bottom: markerRect.top + lineHeight,
    };
    mirror.textContent = '';
    return rect;
  }

  const surface = dom.codeInput.parentElement;
  if (!surface) return null;
  const surfaceRect = surface.getBoundingClientRect();
  const padTop = parseFloat(style.paddingTop) || 0;
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const left = surfaceRect.left + padLeft + measureCodeText(prefix, style);
  const top = surfaceRect.top + padTop + line * lineHeight;
  return { left, right: left, top, bottom: top + lineHeight };
}

// Keep the native caret inside the visible part of the shared scroller. The
// gutter is sticky, so its width is excluded when revealing horizontally.
function revealCodeCaret() {
  if (!isCodeViewKind(state.kind) || !dom.codeScroll || !dom.codeInput) return;
  if (document.activeElement !== dom.codeInput) return;
  const box = codeCaretBox();
  if (!box) return;
  const view = dom.codeScroll.getBoundingClientRect();
  const inset =
    parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--mdv-top-inset')
    ) || 0;
  const margin = 14;
  const top = view.top + inset + margin;
  const bottom = view.bottom - margin;
  let left = view.left + margin;
  if (dom.codeGutter && dom.codeGutter.offsetParent !== null) {
    left = Math.max(left, dom.codeGutter.getBoundingClientRect().right + margin);
  }
  const right = view.right - margin;

  let dx = 0;
  let dy = 0;
  if (box.bottom > bottom) dy = box.bottom - bottom;
  else if (box.top < top) dy = box.top - top;
  if (box.right > right) dx = box.right - right;
  else if (box.left < left) dx = box.left - left;
  if (dy) dom.codeScroll.scrollTop += dy;
  if (dx) dom.codeScroll.scrollLeft += dx;
}

function scheduleRevealCodeCaret() {
  if (codeCaretFrame !== null) return;
  codeCaretFrame = window.requestAnimationFrame(() => {
    codeCaretFrame = null;
    revealCodeCaret();
  });
}

function updateCodeGutter(text) {
  if (!dom.codeGutterInner) return;
  const lines = codeLineCount(text);
  if (lines > 20000) {
    dom.codeGutterInner.textContent = '';
    return;
  }
  const numbers = new Array(lines);
  for (let index = 0; index < lines; index++) numbers[index] = String(index + 1);
  dom.codeGutterInner.textContent = numbers.join('\n');
}

function decorateCodeWhitespace(html) {
  if (!html || (!html.includes(' ') && !html.includes('\t'))) return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const value = node.nodeValue;
    if (!value || (!value.includes(' ') && !value.includes('\t'))) continue;
    const fragment = document.createDocumentFragment();
    let buffer = '';
    const flush = () => {
      if (!buffer) return;
      fragment.appendChild(document.createTextNode(buffer));
      buffer = '';
    };
    for (const ch of value) {
      if (ch === ' ' || ch === '\t') {
        flush();
        const span = document.createElement('span');
        span.className = ch === ' ' ? 'ws-space' : 'ws-tab';
        span.textContent = ch;
        fragment.appendChild(span);
      } else {
        buffer += ch;
      }
    }
    flush();
    node.replaceWith(fragment);
  }
  return template.innerHTML;
}

// Keep the visible text layer in sync with the transparent textarea while
// typing. Syntax highlighting is restored later by renderCodeHighlight().
function renderCodeTextImmediate(text) {
  if (!dom.codeHighlightCode || !dom.codeInput) return;
  const value = text == null ? dom.codeInput.value : text;
  dom.codeHighlightCode.textContent = value;
}

function renderCodeHighlight() {
  if (!dom.codeHighlightCode || !dom.codeInput) return;
  const text = dom.codeInput.value;
  const language = hljsLanguageFor(state.codeLanguage);
  let html;
  if (window.hljs && language) {
    try {
      html = window.hljs.highlight(text, {
        language,
        ignoreIllegals: true,
      }).value;
    } catch (error) {
      html = escapeHtml(text);
    }
  } else {
    html = escapeHtml(text);
  }
  if (state.codeWhitespace) html = decorateCodeWhitespace(html);
  dom.codeHighlightCode.innerHTML = html;
  updateCodeGutter(text);
  if (document.activeElement === dom.codeInput) scheduleRevealCodeCaret();
}

function scheduleCodeHighlight() {
  clearTimeout(codeHighlightTimer);
  codeHighlightTimer = setTimeout(renderCodeHighlight, 180);
}

function applyCodeWrap() {
  document.body.classList.toggle(
    'code-wrap-on',
    isCodeViewKind(state.kind) && !!state.codeWrap
  );
  renderCodeHighlight();
  scheduleRevealCodeCaret();
}

function setCodeValue(text, preserve, selection, scrollTop) {
  if (!dom.codeInput) return;
  dom.codeInput.value = text;
  if (preserve && selection) {
    const max = text.length;
    dom.codeInput.selectionStart = Math.min(selection[0], max);
    dom.codeInput.selectionEnd = Math.min(selection[1], max);
  } else {
    dom.codeInput.selectionStart = 0;
    dom.codeInput.selectionEnd = 0;
  }
  renderCodeHighlight();
  if (dom.codeScroll) {
    dom.codeScroll.scrollTop = preserve && scrollTop ? scrollTop : 0;
    dom.codeScroll.scrollLeft = 0;
  }
  ensureCodeHighlighter();
}

function handleCodeKeydown(event) {
  const input = event.target;
  if (!input || input !== dom.codeInput) return;

  if (event.key === 'F12') {
    event.preventDefault();
    codeNavGoToDefinitionAtCaret();
    return;
  }

  if (event.key === 'Tab') {
    event.preventDefault();
    const start = input.selectionStart;
    const end = input.selectionEnd;
    if (event.shiftKey) {
      const lineStart = input.value.lastIndexOf('\n', start - 1) + 1;
      const lineEnd = input.value.indexOf('\n', lineStart);
      const line = input.value.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      const indent = line.match(/^[ \t]*/);
      if (indent && indent[0].length) {
        const remove = indent[0].startsWith('\t')
          ? 1
          : Math.min(2, indent[0].length);
        input.setRangeText('', lineStart, lineStart + remove, 'preserve');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    input.setRangeText('  ', start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }

  if (event.key === 'Enter' && !event.shiftKey) {
    const start = input.selectionStart;
    const end = input.selectionEnd;
    const before = input.value.slice(0, start);
    const lineStart = before.lastIndexOf('\n') + 1;
    const line = before.slice(lineStart);
    const indent = (line.match(/^[ \t]*/) || [''])[0];
    const extra = /[{\[(]\s*$/.test(line) ? '  ' : '';
    event.preventDefault();
    input.setRangeText('\n' + indent + extra, start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
}


function updateCodeControls() {
  const isCode = state.kind === 'code';
  const isTextView = state.kind === 'text';
  const isCodeView = isCode || isTextView;
  if (dom.codeEditor) dom.codeEditor.hidden = !isCodeView;
  document.body.classList.toggle('code-wrap-on', isCodeView && !!state.codeWrap);
  if (dom.codeEncodingWrap) dom.codeEncodingWrap.hidden = !isCodeView;
  if (dom.codeLanguageWrap) dom.codeLanguageWrap.hidden = !isCode;
  if (!isCodeView) {
    setEncodingMenuOpen(false);
  }
  if (!isCode) {
    setCodeLanguageMenuOpen(false);
  }
  syncEncodingMenu();
  if (dom.codeLanguageLabel) {
    dom.codeLanguageLabel.textContent = codeLanguageLabel(state.codeLanguage);
  }
  syncCodeLanguageMenu();
  const isJson = isCode && state.codeLanguage === 'application/json';
  if (dom.jqBtn) dom.jqBtn.hidden = !isJson;
  if (!isJson) closeJqPanel();
  if (dom.codeWrap) {
    dom.codeWrap.hidden = !isCodeView;
    dom.codeWrap.setAttribute('aria-pressed', String(!!state.codeWrap));
    dom.codeWrap.classList.toggle('is-active', !!state.codeWrap);
  }
  if (dom.codeWhitespace) {
    dom.codeWhitespace.hidden = !isCodeView;
    dom.codeWhitespace.setAttribute('aria-pressed', String(!!state.codeWhitespace));
    dom.codeWhitespace.classList.toggle('is-active', !!state.codeWhitespace);
  }
  if (dom.codeSep) dom.codeSep.hidden = !isCodeView;
  codeNavSyncUI();
}

function syncCodeLanguageMenu() {
  if (!dom.codeLanguageMenu) return;
  dom.codeLanguageMenu.querySelectorAll('[data-language]').forEach((button) => {
    button.setAttribute(
      'aria-selected',
      String(button.dataset.language === state.codeLanguage)
    );
  });
}

function positionStatusMenu(menu, wrap) {
  if (!menu || !wrap) return;
  menu.style.left = '0px';
  const rect = wrap.getBoundingClientRect();
  const width = menu.offsetWidth;
  const viewport = window.innerWidth;
  let left = 0;
  if (rect.left + width > viewport - 8) {
    left = viewport - 8 - width - rect.left;
  }
  if (rect.left + left < 8) {
    left = 8 - rect.left;
  }
  menu.style.left = left + 'px';
}

function setCodeLanguageMenuOpen(open) {
  if (!dom.codeLanguageMenu) return;
  if (!open) {
    dom.codeLanguageMenu.hidden = true;
    if (dom.codeLanguage) {
      dom.codeLanguage.setAttribute('aria-expanded', 'false');
    }
    return;
  }
  dom.codeLanguageMenu.hidden = false;
  positionStatusMenu(dom.codeLanguageMenu, dom.codeLanguageWrap);
  if (dom.codeLanguage) {
    dom.codeLanguage.setAttribute('aria-expanded', 'true');
  }
}

function setCodeLanguage(language) {
  if (!CODE_LANGUAGE_OPTIONS.includes(language)) return;
  state.codeLanguage = language;
  native.send('set-language', { language });
  if (state.kind === 'code') setDocumentKind('code');
  syncCodeLanguageMenu();
  updateStats();
  if (state.codePanelOpen) scheduleCodeNavRefresh(true);
}

/* ------------------------------------------------------------------ *
 * Code navigation: outline, imports and go to definition
 *
 * Parsing is done locally with the vendored tree-sitter WASM grammars. The
 * grammars are loaded lazily for the language of the open code file and only
 * the declarations needed by the sidebar are extracted from the syntax tree.
 * ------------------------------------------------------------------ */
const CODE_NAV_MAX_CHARS = 700 * 1024;
const CODE_NAV_FILE_MAX = 768 * 1024;
const CODE_NAV_SCAN_FILES = 180;
const CODE_NAV_SCAN_DIRS = 90;
const CODE_NAV_ID_TYPES = new Set([
  'identifier',
  'property_identifier',
  'type_identifier',
  'field_identifier',
  'simple_identifier',
  'name',
  'constant',
  'variable_name',
  'word',
  'bare_key',
  'dotted_key',
  'quoted_key',
]);
const CODE_NAV_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.cache',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  'venv',
  '.venv',
  'Pods',
  'bin',
  'obj',
  '.gradle',
  'tmp',
]);

const CODE_NAV_JS_SYMBOLS = {
  function_declaration: { kind: 'function' },
  generator_function_declaration: { kind: 'function' },
  function_expression: { kind: 'function' },
  class_declaration: { kind: 'class' },
  class: { kind: 'class' },
  method_definition: { kind: 'method' },
  field_definition: { kind: 'field', nameField: 'property' },
  public_field_definition: { kind: 'field', nameField: 'property' },
  variable_declarator: { kind: 'variable', special: 'js-variable' },
  formal_parameters: { kind: 'param', special: 'js-params', noOutline: true },
};
const CODE_NAV_TS_SYMBOLS = Object.assign({}, CODE_NAV_JS_SYMBOLS, {
  interface_declaration: { kind: 'interface' },
  type_alias_declaration: { kind: 'type' },
  enum_declaration: { kind: 'enum' },
  abstract_class_declaration: { kind: 'class' },
  namespace_declaration: { kind: 'namespace' },
  module: { kind: 'namespace' },
  property_signature: { kind: 'field' },
  method_signature: { kind: 'method' },
  public_field_definition: { kind: 'field', nameField: 'name' },
});

const CODE_NAV_CONFIGS = {
  javascript: {
    label: 'JavaScript',
    grammar: 'javascript',
    extensions: ['js', 'mjs', 'cjs', 'jsx'],
    symbols: CODE_NAV_JS_SYMBOLS,
    imports: 'js',
    functionContainers: [
      'function_declaration',
      'function_expression',
      'arrow_function',
      'generator_function_declaration',
      'method_definition',
    ],
    fallback: true,
  },
  typescript: {
    label: 'TypeScript',
    grammar: 'typescript',
    extensions: ['ts', 'mts', 'cts'],
    symbols: CODE_NAV_TS_SYMBOLS,
    imports: 'js',
    functionContainers: CODE_NAV_CONFIGS_JS_FUNCTION_CONTAINERS(),
    fallback: true,
  },
  tsx: {
    label: 'TypeScript JSX',
    grammar: 'tsx',
    extensions: ['tsx'],
    symbols: CODE_NAV_TS_SYMBOLS,
    imports: 'js',
    functionContainers: CODE_NAV_CONFIGS_JS_FUNCTION_CONTAINERS(),
    fallback: true,
  },
  python: {
    label: 'Python',
    grammar: 'python',
    extensions: ['py', 'pyw', 'pyi', 'pyx', 'cython'],
    symbols: {
      function_definition: { kind: 'function' },
      class_definition: { kind: 'class' },
      assignment: { kind: 'variable', special: 'python-assignment' },
      parameters: { kind: 'param', special: 'python-params', noOutline: true },
    },
    imports: 'python',
    functionContainers: ['function_definition', 'lambda'],
    fallback: true,
  },
  rust: {
    label: 'Rust',
    grammar: 'rust',
    extensions: ['rs'],
    symbols: {
      function_item: { kind: 'function' },
      function_signature_item: { kind: 'function' },
      struct_item: { kind: 'struct' },
      enum_item: { kind: 'enum' },
      trait_item: { kind: 'trait' },
      union_item: { kind: 'union' },
      type_item: { kind: 'type' },
      const_item: { kind: 'const' },
      static_item: { kind: 'const' },
      mod_item: { kind: 'module' },
      macro_definition: { kind: 'macro' },
      impl_item: {
        kind: 'impl',
        nameField: 'type',
        nameMode: 'lastSegment',
        stripGenerics: true,
      },
      field_declaration: { kind: 'field' },
      enum_variant: { kind: 'variant' },
      let_declaration: { kind: 'variable', special: 'rust-let' },
      parameters: { kind: 'param', special: 'rust-params', noOutline: true },
    },
    imports: 'rust',
    functionContainers: [
      'function_item',
      'function_signature_item',
      'closure_expression',
    ],
    fallback: true,
  },
  go: {
    label: 'Go',
    grammar: 'go',
    extensions: ['go'],
    symbols: {
      function_declaration: { kind: 'function' },
      method_declaration: { kind: 'method' },
      type_spec: { kind: 'type', special: 'go-type' },
      field_declaration: { kind: 'field' },
      method_spec: { kind: 'method' },
      var_spec: { kind: 'variable' },
      const_spec: { kind: 'const' },
      parameter_declaration: { kind: 'param', noOutline: true },
      short_var_declaration: { kind: 'variable', special: 'go-short' },
    },
    imports: 'go',
    functionContainers: [
      'function_declaration',
      'method_declaration',
      'func_literal',
    ],
    fallback: 'directory',
  },
  java: {
    label: 'Java',
    grammar: 'java',
    extensions: ['java'],
    symbols: {
      class_declaration: { kind: 'class' },
      interface_declaration: { kind: 'interface' },
      enum_declaration: { kind: 'enum' },
      record_declaration: { kind: 'record' },
      annotation_type_declaration: { kind: 'annotation' },
      method_declaration: { kind: 'method' },
      constructor_declaration: { kind: 'constructor' },
      compact_constructor_declaration: { kind: 'constructor' },
      variable_declarator: { kind: 'variable', special: 'java-variable' },
      enum_constant: { kind: 'enum-member' },
      formal_parameter: { kind: 'param', noOutline: true },
    },
    imports: 'java',
    functionContainers: [
      'method_declaration',
      'constructor_declaration',
      'compact_constructor_declaration',
      'lambda_expression',
    ],
    fallback: true,
  },
  c: {
    label: 'C',
    grammar: 'c',
    extensions: ['c', 'h'],
    symbols: {
      struct_specifier: { kind: 'struct' },
      union_specifier: { kind: 'union' },
      enum_specifier: { kind: 'enum' },
      enumerator: { kind: 'enum-member' },
      function_definition: { kind: 'function', special: 'c-function' },
      field_declaration: { kind: 'field', special: 'c-field' },
      type_definition: { kind: 'type', special: 'c-typedef' },
      preproc_def: { kind: 'macro' },
      preproc_function_def: { kind: 'macro' },
      declaration: { kind: 'variable', special: 'c-declaration' },
      parameter_list: { kind: 'param', special: 'c-params', noOutline: true },
    },
    imports: 'include',
    functionContainers: ['function_definition', 'lambda_expression'],
    fallback: 'directory',
  },
  cpp: {
    label: 'C++',
    grammar: 'cpp',
    extensions: ['cpp', 'cc', 'cxx', 'c++', 'hpp', 'hh', 'hxx', 'h++', 'h'],
    symbols: {
      struct_specifier: { kind: 'struct' },
      union_specifier: { kind: 'union' },
      class_specifier: { kind: 'class' },
      enum_specifier: { kind: 'enum' },
      enumerator: { kind: 'enum-member' },
      namespace_definition: { kind: 'namespace' },
      function_definition: { kind: 'function', special: 'c-function' },
      field_declaration: { kind: 'field', special: 'c-field' },
      type_definition: { kind: 'type', special: 'c-typedef' },
      preproc_def: { kind: 'macro' },
      preproc_function_def: { kind: 'macro' },
      declaration: { kind: 'variable', special: 'c-declaration' },
      parameter_list: { kind: 'param', special: 'c-params', noOutline: true },
      alias_declaration: { kind: 'type', nameTypes: ['type_identifier'] },
    },
    imports: 'include',
    functionContainers: ['function_definition', 'lambda_expression'],
    fallback: 'directory',
  },
  c_sharp: {
    label: 'C#',
    grammar: 'c_sharp',
    extensions: ['cs'],
    symbols: {
      namespace_declaration: { kind: 'namespace' },
      class_declaration: { kind: 'class' },
      interface_declaration: { kind: 'interface' },
      struct_declaration: { kind: 'struct' },
      enum_declaration: { kind: 'enum' },
      record_declaration: { kind: 'record' },
      delegate_declaration: { kind: 'delegate' },
      method_declaration: { kind: 'method' },
      constructor_declaration: { kind: 'constructor' },
      destructor_declaration: { kind: 'destructor' },
      property_declaration: { kind: 'property' },
      variable_declarator: { kind: 'variable', special: 'csharp-variable' },
      enum_member_declaration: { kind: 'enum-member' },
      parameter: { kind: 'param', noOutline: true },
    },
    imports: 'csharp',
    functionContainers: [
      'method_declaration',
      'constructor_declaration',
      'destructor_declaration',
      'local_function_statement',
      'lambda_expression',
    ],
    fallback: true,
  },
  objectivec: {
    label: 'Objective-C',
    grammar: 'objc',
    extensions: ['m', 'mm', 'h'],
    symbols: {
      class_interface: { kind: 'class', nameTypes: ['identifier'] },
      class_implementation: { kind: 'class', nameTypes: ['identifier'] },
      method_declaration: { kind: 'method', nameTypes: ['identifier'] },
      method_definition: { kind: 'method', nameTypes: ['identifier'] },
      struct_declarator: { kind: 'field', nameTypes: ['identifier'] },
      function_definition: { kind: 'function', special: 'c-function' },
      declaration: { kind: 'variable', special: 'c-declaration' },
      struct_specifier: { kind: 'struct' },
      union_specifier: { kind: 'union' },
      enum_specifier: { kind: 'enum' },
      preproc_def: { kind: 'macro' },
      parameter_list: { kind: 'param', special: 'c-params', noOutline: true },
    },
    imports: 'include',
    functionContainers: [
      'method_definition',
      'method_declaration',
      'function_definition',
      'block_literal_expression',
    ],
    fallback: 'directory',
  },
  kotlin: {
    label: 'Kotlin',
    grammar: 'kotlin',
    extensions: ['kt', 'kts'],
    symbols: {
      class_declaration: { kind: 'class', nameTypes: ['type_identifier'] },
      object_declaration: { kind: 'object', nameTypes: ['type_identifier'] },
      type_alias: { kind: 'type', nameTypes: ['type_identifier'] },
      function_declaration: {
        kind: 'function',
        nameTypes: ['simple_identifier'],
      },
      property_declaration: { kind: 'field', special: 'kotlin-property' },
      enum_entry: { kind: 'enum-member', nameTypes: ['simple_identifier'] },
      parameter: { kind: 'param', nameTypes: ['simple_identifier'], noOutline: true },
    },
    imports: 'kotlin',
    functionContainers: [
      'function_declaration',
      'anonymous_function',
      'lambda_literal',
    ],
    fallback: true,
  },
  swift: {
    label: 'Swift',
    grammar: 'swift',
    extensions: ['swift'],
    symbols: {
      class_declaration: { kind: 'class', special: 'swift-class' },
      protocol_declaration: { kind: 'protocol' },
      function_declaration: { kind: 'function' },
      protocol_function_declaration: { kind: 'method' },
      property_declaration: { kind: 'field' },
      enum_entry: { kind: 'enum-member' },
      typealias_declaration: { kind: 'type' },
      parameter: { kind: 'param', noOutline: true },
    },
    imports: 'swift',
    functionContainers: [
      'function_declaration',
      'init_declaration',
      'deinit_declaration',
      'closure_expression',
    ],
    fallback: true,
  },
  php: {
    label: 'PHP',
    grammar: 'php',
    extensions: ['php', 'phtml', 'php3', 'php4', 'php5', 'phps'],
    symbols: {
      namespace_definition: { kind: 'namespace' },
      class_declaration: { kind: 'class' },
      interface_declaration: { kind: 'interface' },
      trait_declaration: { kind: 'trait' },
      enum_declaration: { kind: 'enum' },
      method_declaration: { kind: 'method' },
      function_definition: { kind: 'function' },
      property_element: { kind: 'field', special: 'php-field', stripDollar: true },
      const_element: { kind: 'const' },
      enum_case: { kind: 'enum-member' },
    },
    imports: 'php',
    functionContainers: [
      'function_definition',
      'method_declaration',
      'anonymous_function',
      'arrow_function',
    ],
    fallback: true,
  },
  ruby: {
    label: 'Ruby',
    grammar: 'ruby',
    extensions: ['rb', 'rake', 'gemspec'],
    symbols: {
      module: { kind: 'module' },
      class: { kind: 'class' },
      method: { kind: 'method' },
      singleton_method: { kind: 'method' },
      assignment: { kind: 'variable', special: 'ruby-assignment' },
    },
    imports: 'ruby',
    functionContainers: ['method', 'singleton_method'],
    fallback: true,
  },
  bash: {
    label: 'Shell',
    grammar: 'bash',
    extensions: ['sh', 'bash', 'zsh', 'fish', 'ksh'],
    symbols: {
      function_definition: { kind: 'function' },
      variable_assignment: { kind: 'variable' },
    },
    imports: 'bash',
    functionContainers: ['function_definition'],
    fallback: true,
  },
  lua: {
    label: 'Lua',
    grammar: 'lua',
    extensions: ['lua'],
    symbols: {
      function_declaration: { kind: 'function', nameMode: 'lastSegment' },
      assignment_statement: { kind: 'variable', special: 'lua-assignment' },
    },
    imports: 'lua',
    functionContainers: ['function_declaration'],
    fallback: true,
  },
  json: {
    label: 'JSON',
    grammar: 'json',
    extensions: ['json', 'jsonc', 'json5'],
    symbols: { pair: { kind: 'key', nameField: 'key' } },
    imports: null,
    functionContainers: [],
    fallback: false,
  },
  css: {
    label: 'CSS',
    grammar: 'css',
    extensions: ['css', 'scss', 'sass', 'less'],
    symbols: {
      rule_set: { kind: 'selector', special: 'css-selector' },
      keyframes_statement: { kind: 'keyframes', special: 'css-keyframes' },
      media_statement: { kind: 'media', special: 'css-media' },
    },
    imports: 'css',
    functionContainers: [],
    fallback: false,
  },
  html: {
    label: 'HTML',
    grammar: 'html',
    extensions: [
      'html',
      'htm',
      'xhtml',
      'xml',
      'svg',
      'xsd',
      'xsl',
      'xslt',
      'plist',
      'vue',
      'svelte',
    ],
    symbols: {
      element: { kind: 'element', special: 'html-element' },
    },
    imports: 'html',
    functionContainers: [],
    fallback: false,
  },
  toml: {
    label: 'TOML',
    grammar: 'toml',
    extensions: ['toml'],
    symbols: {
      pair: { kind: 'key', nameField: null, nameTypes: ['bare_key', 'dotted_key', 'quoted_key'] },
      table: { kind: 'table', nameField: null, nameTypes: ['bare_key', 'dotted_key', 'quoted_key'] },
      table_array_element: {
        kind: 'table',
        nameField: null,
        nameTypes: ['bare_key', 'dotted_key', 'quoted_key'],
      },
    },
    imports: null,
    functionContainers: [],
    fallback: false,
  },
  yaml: {
    label: 'YAML',
    grammar: 'yaml',
    extensions: ['yaml', 'yml'],
    symbols: {
      block_mapping_pair: { kind: 'key', nameField: 'key' },
      flow_pair: { kind: 'key', nameField: 'key' },
    },
    imports: null,
    functionContainers: [],
    fallback: false,
  },
  scala: {
    label: 'Scala',
    grammar: 'scala',
    extensions: ['scala', 'sc'],
    symbols: {
      class_definition: { kind: 'class' },
      object_definition: { kind: 'object' },
      trait_definition: { kind: 'trait' },
      enum_definition: { kind: 'enum' },
      function_definition: { kind: 'function' },
      function_declaration: { kind: 'function' },
      val_definition: { kind: 'field', nameField: 'pattern' },
      var_definition: { kind: 'field', nameField: 'pattern' },
      type_definition: { kind: 'type' },
    },
    imports: 'scala',
    functionContainers: [
      'function_definition',
      'function_declaration',
      'lambda_expression',
    ],
    fallback: true,
  },
};

function CODE_NAV_CONFIGS_JS_FUNCTION_CONTAINERS() {
  return [
    'function_declaration',
    'function_expression',
    'arrow_function',
    'generator_function_declaration',
    'method_definition',
  ];
}

const CODE_NAV_MIME_TO_LANGUAGE = {
  'application/json': 'json',
  'text/javascript': 'javascript',
  'text/jsx': 'javascript',
  'application/typescript': 'typescript',
  'text/html': 'html',
  'application/xml': 'html',
  'text/css': 'css',
  'text/x-python': 'python',
  'text/x-rustsrc': 'rust',
  'text/x-go': 'go',
  'text/x-csrc': 'c',
  'text/x-c++src': 'cpp',
  'text/x-csharp': 'c_sharp',
  'text/x-java': 'java',
  'text/x-kotlin': 'kotlin',
  'text/x-scala': 'scala',
  'text/x-swift': 'swift',
  'application/x-httpd-php': 'php',
  'text/x-ruby': 'ruby',
  'text/x-lua': 'lua',
  'text/x-sh': 'bash',
  'text/x-toml': 'toml',
  'text/x-yaml': 'yaml',
};

const CODE_NAV_EXT_TO_LANGUAGE = (() => {
  const map = {};
  for (const [language, config] of Object.entries(CODE_NAV_CONFIGS)) {
    for (const extension of config.extensions) {
      if (extension === 'h') continue;
      map[extension] = language;
    }
  }
  map.h = 'c';
  return map;
})();

function codeNavNormalizePath(value) {
  const parts = [];
  const input = String(value || '').replace(/\\/g, '/');
  const absolute = input.startsWith('/');
  for (const part of input.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return (absolute ? '/' : '') + parts.join('/');
}

function codeNavDirname(path) {
  const normalized = codeNavNormalizePath(path);
  const index = normalized.lastIndexOf('/');
  if (index <= 0) return index === 0 ? '/' : '';
  return normalized.slice(0, index);
}

function codeNavBasename(path) {
  const normalized = codeNavNormalizePath(path);
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function codeNavExtension(path) {
  const name = codeNavBasename(path);
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

function codeNavJoin(base, relative) {
  const relativePath = String(relative || '').replace(/\\/g, '/');
  if (relativePath.startsWith('/')) return codeNavNormalizePath(relativePath);
  return codeNavNormalizePath(String(base || '') + '/' + relativePath);
}

function codeNavSamePath(left, right) {
  return codeNavNormalizePath(left) === codeNavNormalizePath(right);
}

function codeNavLineCount(text) {
  return (String(text || '').match(/\n/g) || []).length;
}

function codeNavHash(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index++) {
    hash = ((hash << 5) + hash + text.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function codeNavCollapse(text, limit) {
  const value = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (limit && value.length > limit) return value.slice(0, limit - 1) + '…';
  return value;
}

function codeNavLanguageForFile(path, hint) {
  const hintLanguage = CODE_NAV_CONFIGS[hint]
    ? hint
    : CODE_NAV_MIME_TO_LANGUAGE[hint] || null;
  const extension = codeNavExtension(path);
  if (hintLanguage && CODE_NAV_CONFIGS[hintLanguage]) {
    if (!extension || CODE_NAV_CONFIGS[hintLanguage].extensions.includes(extension)) {
      return hintLanguage;
    }
  }
  if (extension && CODE_NAV_EXT_TO_LANGUAGE[extension]) {
    const language = CODE_NAV_EXT_TO_LANGUAGE[extension];
    if (CODE_NAV_CONFIGS[language]) return language;
  }
  return hintLanguage || null;
}

function codeNavLanguageForCurrent() {
  const language = state.docPath
    ? codeNavLanguageForFile(state.docPath, state.codeLanguage)
    : CODE_NAV_MIME_TO_LANGUAGE[state.codeLanguage] || null;
  return language && CODE_NAV_CONFIGS[language] ? language : null;
}

let codeNavRuntimePromise = null;
const codeNavGrammarCache = new Map();
const codeNavFileCache = new Map();
const codeNavDirCache = new Map();
const codeNavCargoRootCache = new Map();

async function codeNavEnsureRuntime() {
  if (!codeNavRuntimePromise) {
    codeNavRuntimePromise = (async () => {
      if (!window.TreeSitter) {
        await loadScript(ASSET_BASE + 'vendor/treesitter/tree-sitter.js');
      }
      if (!window.TreeSitter) throw new Error('tree-sitter could not be loaded');
      const wasm = await nativeRequest(
        'read-asset',
        { path: 'vendor/treesitter/tree-sitter.wasm' },
        60000
      );
      await window.TreeSitter.Parser.init({
        wasmBinary: base64ToBytes(wasm.data),
        locateFile: (file) =>
          ASSET_BASE + 'vendor/treesitter/' + String(file || ''),
      });
      return window.TreeSitter;
    })().catch((error) => {
      codeNavRuntimePromise = null;
      throw error;
    });
  }
  return codeNavRuntimePromise;
}

async function codeNavParserFor(grammar) {
  let promise = codeNavGrammarCache.get(grammar);
  if (promise) return promise;
  promise = (async () => {
    const TreeSitter = await codeNavEnsureRuntime();
    const asset = await nativeRequest(
      'read-asset',
      { path: 'vendor/treesitter/grammars/tree-sitter-' + grammar + '.wasm' },
      60000
    );
    const language = await TreeSitter.Language.load(base64ToBytes(asset.data));
    return { language, parser: null };
  })();
  codeNavGrammarCache.set(grammar, promise);
  try {
    return await promise;
  } catch (error) {
    codeNavGrammarCache.delete(grammar);
    throw error;
  }
}

function codeNavCleanName(raw, descriptor) {
  let name = String(raw == null ? '' : raw).trim();
  if (!name) return '';
  if (name.length > 1) {
    const first = name[0];
    const last = name[name.length - 1];
    if ((first === '"' || first === "'" || first === '`') && first === last) {
      name = name.slice(1, -1);
    }
  }
  if (descriptor && descriptor.stripDollar) name = name.replace(/^\$/, '');
  if (descriptor && descriptor.nameMode === 'lastSegment') {
    name = name.split(/\s+as\s+|::|\.|\\/).pop() || name;
  }
  if (descriptor && descriptor.stripGenerics) {
    name = name
      .replace(/<.*$/, '')
      .replace(/^&(?:mut\s+)?/, '')
      .replace(/^dyn\s+/, '');
  }
  return name.trim();
}

function codeNavNameNode(node, descriptor) {
  const field = descriptor.nameField === undefined ? 'name' : descriptor.nameField;
  let target = field ? node.childForFieldName(field) : null;
  if (!target && descriptor.nameTypes) {
    target = node.namedChildren.find((child) =>
      descriptor.nameTypes.includes(child.type)
    );
  }
  if (!target && descriptor.nameField === undefined) {
    for (const child of node.namedChildren) {
      if (CODE_NAV_ID_TYPES.has(child.type)) {
        target = child;
        break;
      }
    }
  }
  return target || null;
}

function codeNavSnippet(source, node) {
  const start = node.startIndex || 0;
  const slice = String(source).slice(start, start + 180);
  return codeNavCollapse(slice.split('\n')[0], 150);
}

function codeNavFirstDescendant(node, types, skip) {
  if (!node) return null;
  const wanted = types instanceof Set ? types : new Set(types);
  const stack = [];
  for (let index = node.namedChildren.length - 1; index >= 0; index--) {
    stack.push(node.namedChildren[index]);
  }
  while (stack.length) {
    const current = stack.pop();
    if (current.type && wanted.has(current.type)) return current;
    if (skip && skip.has(current.type)) continue;
    for (let index = current.namedChildren.length - 1; index >= 0; index--) {
      stack.push(current.namedChildren[index]);
    }
  }
  return null;
}

function codeNavContainsType(node, type) {
  if (!node) return false;
  if (node.type === type) return true;
  for (const child of node.namedChildren) {
    if (codeNavContainsType(child, type)) return true;
  }
  return false;
}

function codeNavCDeclaratorName(node) {
  if (!node) return null;
  const visit = (current) => {
    if (!current) return null;
    if (
      current.type === 'identifier' ||
      current.type === 'field_identifier' ||
      current.type === 'type_identifier'
    ) {
      return current;
    }
    if (
      current.type === 'function_declarator' ||
      current.type === 'init_declarator' ||
      current.type === 'pointer_declarator' ||
      current.type === 'reference_declarator' ||
      current.type === 'array_declarator' ||
      current.type === 'parenthesized_declarator' ||
      current.type === 'attributed_declarator'
    ) {
      const inner = visit(current.childForFieldName('declarator'));
      if (inner) return inner;
    }
    if (current.type === 'qualified_identifier') {
      const inner = visit(current.childForFieldName('name'));
      if (inner) return inner;
    }
    return codeNavFirstDescendant(current, [
      'identifier',
      'field_identifier',
    ]);
  };
  return visit(node);
}

function codeNavHtmlText(node) {
  const parts = [];
  const visit = (current) => {
    if (!current) return;
    if (current.type === 'script_element' || current.type === 'style_element') return;
    if (current.type === 'text') {
      parts.push(current.text);
      return;
    }
    for (const child of current.namedChildren) visit(child);
  };
  visit(node);
  return codeNavCollapse(parts.join(' '), 100);
}

function codeNavHtmlAttribute(startTag, name) {
  if (!startTag) return null;
  for (const child of startTag.namedChildren) {
    if (child.type !== 'attribute') continue;
    const match = String(child.text).match(/^\s*([^\s=]+)\s*=\s*([\s\S]*)$/);
    if (!match || match[1].toLowerCase() !== name.toLowerCase()) continue;
    return codeNavCleanName(match[2], null);
  }
  return null;
}

function codeNavScopeRange(ancestors, config, lineCount) {
  const scopeKinds = new Set([
    'class',
    'struct',
    'interface',
    'trait',
    'impl',
    'enum',
    'namespace',
    'module',
    'object',
    'record',
    'extension',
    'protocol',
    'union',
  ]);
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const ancestor = ancestors[index];
    if (config.functionContainers.includes(ancestor.type)) {
      return {
        start: ancestor.startPosition.row,
        end: ancestor.endPosition.row,
      };
    }
    const descriptor = config.symbols[ancestor.type];
    if (descriptor && scopeKinds.has(descriptor.kind)) {
      return {
        start: ancestor.startPosition.row,
        end: ancestor.endPosition.row,
      };
    }
  }
  return { start: 0, end: lineCount };
}

function codeNavMakeSymbol(ctx, nameNode, kind, node, descriptor, ancestors, nameOverride) {
  const name =
    nameOverride !== undefined
      ? String(nameOverride || '').trim()
      : codeNavCleanName(nameNode ? nameNode.text : '', descriptor);
  if (!name) return null;
  const insideFunction = ancestors.some((ancestor) =>
    ctx.config.functionContainers.includes(ancestor.type)
  );
  let outline = !descriptor.noOutline;
  if (kind === 'param') outline = false;
  else if (kind === 'variable' || kind === 'field' || kind === 'const') {
    outline = !insideFunction;
  }
  const scope = codeNavScopeRange(ancestors, ctx.config, ctx.lineCount);
  const start = node.startPosition;
  const end = node.endPosition;
  const nameStart = nameNode ? nameNode.startPosition : start;
  return {
    name,
    kind,
    line: start.row,
    column: start.column,
    endLine: end.row,
    nameLine: nameStart.row,
    nameColumn: nameStart.column,
    detail: codeNavSnippet(ctx.source, node),
    outline,
    scopeStartLine: scope.start,
    scopeEndLine: scope.end,
  };
}

function codeNavSpecialSymbols(ctx, node, ancestors, descriptor) {
  const language = ctx.language;
  const config = ctx.config;
  const symbols = [];
  const add = (nameNode, kind, targetNode, nameOverride) => {
    const symbol = codeNavMakeSymbol(
      ctx,
      nameNode,
      kind,
      targetNode || node,
      descriptor,
      ancestors,
      nameOverride
    );
    if (symbol) symbols.push(symbol);
  };

  switch (descriptor.special) {
    case 'js-variable': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) break;
      let kind = 'variable';
      const value = node.childForFieldName('value');
      if (value) {
        if (
          value.type === 'arrow_function' ||
          value.type === 'function_expression' ||
          value.type === 'function' ||
          value.type === 'generator_function'
        ) {
          kind = 'function';
        } else if (value.type === 'class' || value.type === 'class_expression') {
          kind = 'class';
        }
      }
      add(nameNode, kind, node);
      break;
    }
    case 'js-params': {
      for (const child of node.namedChildren) {
        let target = null;
        if (child.type === 'identifier') target = child;
        else if (
          child.type === 'required_parameter' ||
          child.type === 'optional_parameter'
        ) {
          target =
            child.childForFieldName('pattern') ||
            codeNavFirstDescendant(child, ['identifier']);
        } else if (
          child.type === 'assignment_pattern' ||
          child.type === 'rest_pattern' ||
          child.type === 'object_pattern' ||
          child.type === 'array_pattern'
        ) {
          target =
            child.childForFieldName('left') ||
            child.childForFieldName('pattern') ||
            codeNavFirstDescendant(child, ['identifier']);
        } else {
          target = codeNavFirstDescendant(child, ['identifier']);
        }
        if (target) add(target, 'param', child);
      }
      break;
    }
    case 'python-assignment': {
      const left = node.childForFieldName('left');
      if (!left || left.type !== 'identifier') break;
      const value = node.childForFieldName('value');
      const kind = value && value.type === 'lambda' ? 'function' : 'variable';
      add(left, kind, node);
      break;
    }
    case 'python-params': {
      for (const child of node.namedChildren) {
        const target =
          child.childForFieldName('name') ||
          child.childForFieldName('pattern') ||
          child.childForFieldName('left') ||
          (child.type === 'identifier'
            ? child
            : codeNavFirstDescendant(child, ['identifier']));
        if (target) add(target, 'param', child);
      }
      break;
    }
    case 'rust-let': {
      const pattern = node.childForFieldName('pattern');
      if (pattern && pattern.type === 'identifier') add(pattern, 'variable', node);
      break;
    }
    case 'rust-params': {
      for (const child of node.namedChildren) {
        if (child.type === 'self_parameter') continue;
        const target =
          child.childForFieldName('pattern') ||
          (child.type === 'identifier'
            ? child
            : codeNavFirstDescendant(child, ['identifier']));
        if (target) add(target, 'param', child);
      }
      break;
    }
    case 'go-type': {
      const nameNode = node.childForFieldName('name');
      if (!nameNode) break;
      const typeNode = node.childForFieldName('type');
      const typeText = typeNode ? typeNode.text.trim() : '';
      let kind = 'type';
      if (/^struct\b/.test(typeText)) kind = 'struct';
      else if (/^interface\b/.test(typeText)) kind = 'interface';
      add(nameNode, kind, node);
      break;
    }
    case 'go-short': {
      const left = node.childForFieldName('left');
      if (!left) break;
      const targets =
        left.type === 'identifier'
          ? [left]
          : left.namedChildren.filter((child) => child.type === 'identifier');
      for (const target of targets) add(target, 'variable', node);
      break;
    }
    case 'java-variable': {
      const nameNode =
        node.childForFieldName('name') ||
        codeNavFirstDescendant(node, ['identifier']);
      if (!nameNode) break;
      const kind = ancestors.some((ancestor) => ancestor.type === 'field_declaration')
        ? 'field'
        : 'variable';
      add(nameNode, kind, node);
      break;
    }
    case 'c-function': {
      const nameNode = codeNavCDeclaratorName(node.childForFieldName('declarator'));
      if (!nameNode) break;
      const kind = ancestors.some(
        (ancestor) =>
          ancestor.type === 'class_specifier' ||
          ancestor.type === 'struct_specifier' ||
          ancestor.type === 'union_specifier'
      )
        ? 'method'
        : 'function';
      add(nameNode, kind, node);
      break;
    }
    case 'c-field': {
      const declarator = node.childForFieldName('declarator');
      const nameNode = codeNavCDeclaratorName(declarator);
      if (!nameNode) break;
      const kind = codeNavContainsType(declarator, 'function_declarator')
        ? 'method'
        : 'field';
      add(nameNode, kind, node);
      break;
    }
    case 'c-typedef': {
      const nameNode = codeNavCDeclaratorName(node.childForFieldName('declarator'));
      if (nameNode) add(nameNode, 'type', node);
      break;
    }
    case 'c-declaration': {
      let declarators = [];
      const field = node.childForFieldName('declarator');
      if (field) declarators = [field];
      else {
        const declaratorTypes = new Set([
          'init_declarator',
          'identifier',
          'pointer_declarator',
          'array_declarator',
          'function_declarator',
          'parenthesized_declarator',
          'reference_declarator',
          'field_identifier',
        ]);
        declarators = node.namedChildren.filter((child) =>
          declaratorTypes.has(child.type)
        );
      }
      for (const declarator of declarators) {
        const nameNode = codeNavCDeclaratorName(declarator);
        if (!nameNode) continue;
        let kind = 'variable';
        if (codeNavContainsType(declarator, 'function_declarator')) {
          kind = 'function';
        } else if (
          ancestors.some(
            (ancestor) =>
              ancestor.type === 'class_specifier' ||
              ancestor.type === 'struct_specifier' ||
              ancestor.type === 'union_specifier'
          )
        ) {
          kind = 'field';
        }
        add(nameNode, kind, node);
      }
      break;
    }
    case 'c-params': {
      for (const child of node.namedChildren) {
        if (
          child.type !== 'parameter_declaration' &&
          child.type !== 'variadic_parameter' &&
          child.type !== 'optional_parameter_declaration'
        ) {
          continue;
        }
        const declarator = child.childForFieldName('declarator');
        const nameNode = codeNavCDeclaratorName(declarator);
        if (nameNode) add(nameNode, 'param', child);
      }
      break;
    }
    case 'csharp-variable': {
      const nameNode =
        node.namedChildren.find((child) => child.type === 'identifier') ||
        codeNavFirstDescendant(node, ['identifier']);
      if (!nameNode) break;
      const kind = ancestors.some(
        (ancestor) =>
          ancestor.type === 'field_declaration' ||
          ancestor.type === 'event_field_declaration'
      )
        ? 'field'
        : 'variable';
      add(nameNode, kind, node);
      break;
    }
    case 'kotlin-property': {
      const declaration = node.namedChildren.find(
        (child) => child.type === 'variable_declaration'
      );
      const nameNode =
        (declaration &&
          (declaration.childForFieldName('name') ||
            codeNavFirstDescendant(declaration, ['simple_identifier']))) ||
        codeNavFirstDescendant(node, ['simple_identifier']);
      if (!nameNode) break;
      const inFunction = ancestors.some((ancestor) =>
        config.functionContainers.includes(ancestor.type)
      );
      add(nameNode, inFunction ? 'variable' : 'field', node);
      break;
    }
    case 'swift-class': {
      let nameNode = node.childForFieldName('name');
      let nameOverride;
      const kindMatch = String(node.text)
        .trim()
        .match(/^(?:@\w+\s+)*(class|struct|enum|extension|actor)\b/);
      let kind = kindMatch ? kindMatch[1] : 'class';
      if (!nameNode) {
        nameNode =
          node.namedChildren.find(
            (child) =>
              child.type === 'user_type' ||
              child.type === 'type_identifier' ||
              child.type === 'simple_identifier'
          ) || null;
        if (nameNode) nameOverride = codeNavCleanName(nameNode.text, { nameMode: 'lastSegment' });
      }
      if (nameNode) add(nameNode, kind, node, nameOverride);
      break;
    }
    case 'php-field': {
      const nameNode = codeNavFirstDescendant(node, ['variable_name']);
      if (nameNode) add(nameNode, 'field', node);
      break;
    }
    case 'ruby-assignment': {
      const left = node.childForFieldName('left');
      if (!left) break;
      if (left.type === 'constant') add(left, 'constant', node);
      else if (left.type === 'identifier') add(left, 'variable', node);
      break;
    }
    case 'lua-assignment': {
      const list =
        node.namedChildren.find((child) => child.type === 'variable_list') ||
        node.childForFieldName('left');
      if (!list) break;
      if (list.type === 'identifier') {
        add(list, 'variable', node);
        break;
      }
      const seen = new Set();
      for (const child of list.namedChildren) {
        if (child.type !== 'identifier') continue;
        if (seen.has(child.startIndex)) continue;
        seen.add(child.startIndex);
        add(child, 'variable', node);
      }
      break;
    }
    case 'css-selector': {
      const selector = node.namedChildren.find(
        (child) => child.type === 'selectors'
      );
      if (selector) {
        add(selector, 'selector', node, codeNavCollapse(selector.text, 100));
      }
      break;
    }
    case 'css-keyframes': {
      const nameNode = node.namedChildren.find(
        (child) => child.type === 'keyframes_name'
      );
      if (nameNode) add(nameNode, 'keyframes', node);
      break;
    }
    case 'css-media': {
      const feature = node.namedChildren.find(
        (child) => child.type === 'feature_query'
      );
      const label = codeNavCollapse(feature ? feature.text : '@media', 90);
      add(feature || node, 'media', node, '@media ' + label);
      break;
    }
    case 'html-element': {
      const startTag = node.namedChildren.find(
        (child) => child.type === 'start_tag'
      );
      if (!startTag) break;
      const tagNode = startTag.namedChildren.find(
        (child) => child.type === 'tag_name'
      );
      if (!tagNode) break;
      const tag = tagNode.text.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const text = codeNavHtmlText(node) || tag;
        add(tagNode, 'heading', node, text);
      } else if (tag === 'title') {
        add(tagNode, 'title', node, codeNavHtmlText(node) || 'title');
      } else {
        const id = codeNavHtmlAttribute(startTag, 'id');
        if (id) add(tagNode, 'anchor', node, '#' + id);
      }
      break;
    }
    default:
      break;
  }
  return symbols;
}

function codeNavSymbolsForNode(ctx, node, ancestors) {
  if (
    (ctx.language === 'c' ||
      ctx.language === 'cpp' ||
      ctx.language === 'objectivec') &&
    (node.type === 'struct_specifier' ||
      node.type === 'union_specifier' ||
      node.type === 'class_specifier' ||
      node.type === 'enum_specifier') &&
    !String(node.text).includes('{')
  ) {
    // Forward declarations and type references such as `struct Node *next`
    // are not definitions.
    return [];
  }
  if (
    (ctx.language === 'javascript' ||
      ctx.language === 'typescript' ||
      ctx.language === 'tsx') &&
    node.type === 'export_statement' &&
    !node.childForFieldName('source') &&
    /^\s*export\s+default\b/.test(node.text)
  ) {
    const declaration =
      node.childForFieldName('declaration') ||
      node.namedChildren.find((child) =>
        [
          'function_declaration',
          'generator_function_declaration',
          'class_declaration',
          'abstract_class_declaration',
          'function_expression',
          'class',
          'class_expression',
        ].includes(child.type)
      );
    if (declaration) {
      const nameNode =
        declaration.childForFieldName('name') ||
        codeNavFirstDescendant(declaration, [
          'identifier',
          'type_identifier',
        ]);
      const declarationDescriptor = ctx.config.symbols[declaration.type];
      const kind = declarationDescriptor
        ? declarationDescriptor.kind
        : 'function';
      const symbol = codeNavMakeSymbol(
        ctx,
        nameNode || declaration,
        kind === 'class' ? 'class' : 'function',
        declaration,
        { kind, noOutline: true },
        ancestors,
        'default'
      );
      return symbol ? [symbol] : [];
    }
  }
  const descriptor = ctx.config.symbols[node.type];
  if (!descriptor) return [];
  if (descriptor.special) {
    return codeNavSpecialSymbols(ctx, node, ancestors, descriptor);
  }
  const nameNode = codeNavNameNode(node, descriptor);
  if (!nameNode) return [];
  let kind = descriptor.kind;
  if (ctx.language === 'kotlin') {
    if (node.type === 'class_declaration') {
      if (/^\s*interface\b/.test(node.text)) kind = 'interface';
      else if (/^\s*enum\s+class\b/.test(node.text)) kind = 'enum';
    } else if (
      kind === 'function' &&
      ancestors.some(
        (ancestor) =>
          ancestor.type === 'class_declaration' ||
          ancestor.type === 'object_declaration'
      )
    ) {
      kind = 'method';
    }
  } else if (
    (ctx.language === 'python' ||
      ctx.language === 'rust' ||
      ctx.language === 'swift' ||
      ctx.language === 'scala') &&
    kind === 'function' &&
    ancestors.some(
      (ancestor) =>
        ancestor.type === 'class_definition' ||
        ancestor.type === 'class_declaration' ||
        ancestor.type === 'impl_item' ||
        ancestor.type === 'trait_item' ||
        ancestor.type === 'object_definition' ||
        ancestor.type === 'trait_definition'
    )
  ) {
    kind = 'method';
  }
  const symbol = codeNavMakeSymbol(
    ctx,
    nameNode,
    kind,
    node,
    descriptor,
    ancestors
  );
  return symbol ? [symbol] : [];
}

function codeNavStringValue(node) {
  if (!node) return '';
  return codeNavCleanName(node.text, null);
}

function codeNavPushImport(list, node, data) {
  if (!data || typeof data.source !== 'string') return;
  const entry = {
    name: String(data.name || ''),
    original:
      data.original === undefined ? String(data.name || '') : String(data.original || ''),
    source: data.source,
    kind: data.kind || 'import',
    line: node.startPosition.row,
    column: node.startPosition.column,
    system: !!data.system,
    relativeToDir: !!data.relativeToDir,
    fileHint: data.fileHint || '',
  };
  list.push(entry);
}

function codeNavDescendants(node, type) {
  const found = [];
  const visit = (current) => {
    for (const child of current.namedChildren) {
      if (child.type === type) found.push(child);
      visit(child);
    }
  };
  visit(node);
  return found;
}

function codeNavJsImports(ctx, node, ancestors) {
  const out = [];
  if (node.type === 'import_statement') {
    const sourceNode = node.childForFieldName('source');
    if (!sourceNode) return out;
    const source = codeNavStringValue(sourceNode);
    const clause = node.namedChildren.find(
      (child) => child.type === 'import_clause'
    );
    const names = [];
    if (clause) {
      for (const child of clause.namedChildren) {
        if (child.type === 'identifier') {
          names.push({ name: child.text, original: 'default', node: child });
        } else if (child.type === 'namespace_import') {
          const target = child.namedChildren.find(
            (part) => part.type === 'identifier'
          );
          if (target) names.push({ name: target.text, original: '*', node: target });
        } else if (child.type === 'named_imports') {
          for (const spec of child.namedChildren) {
            if (spec.type !== 'import_specifier') continue;
            const imported = spec.childForFieldName('name');
            const alias = spec.childForFieldName('alias');
            const target =
              imported ||
              spec.namedChildren.find((part) => part.type === 'identifier');
            if (!target) continue;
            names.push({
              name: (alias || target).text,
              original: target.text,
              node: alias || target,
            });
          }
        }
      }
    }
    if (!names.length) {
      codeNavPushImport(out, node, { name: '', source, kind: 'js' });
    } else {
      for (const name of names) {
        codeNavPushImport(out, node, {
          name: name.name,
          original: name.original,
          source,
          kind: 'js',
        });
      }
    }
    return out;
  }
  if (node.type === 'export_statement') {
    const sourceNode = node.childForFieldName('source');
    if (!sourceNode) return out;
    const source = codeNavStringValue(sourceNode);
    const specs = codeNavDescendants(node, 'export_specifier');
    if (!specs.length) {
      codeNavPushImport(out, node, { name: '', source, kind: 'js-reexport' });
    } else {
      for (const spec of specs) {
        const imported = spec.childForFieldName('name');
        const alias = spec.childForFieldName('alias');
        const target =
          imported ||
          spec.namedChildren.find((part) => part.type === 'identifier');
        if (!target) continue;
        codeNavPushImport(out, node, {
          name: (alias || target).text,
          original: target.text,
          source,
          kind: 'js-reexport',
        });
      }
    }
    return out;
  }
  if (node.type === 'call_expression') {
    const functionNode = node.childForFieldName('function');
    if (!functionNode || functionNode.text !== 'require') return out;
    const argument = codeNavFirstDescendant(node, ['string']);
    if (!argument) return out;
    codeNavPushImport(out, node, {
      name: '',
      source: codeNavStringValue(argument),
      kind: 'require',
    });
  }
  return out;
}

function codeNavPythonImports(ctx, node, ancestors) {
  const out = [];
  if (node.type === 'import_statement') {
    for (const child of node.namedChildren) {
      if (child.type === 'aliased_import') {
        const nameNode = child.childForFieldName('name');
        const alias = child.childForFieldName('alias');
        if (!nameNode) continue;
        codeNavPushImport(out, node, {
          name: (alias || nameNode).text,
          original: '',
          source: nameNode.text,
          kind: 'python',
        });
      } else if (child.type === 'dotted_name') {
        const segments = child.text.split('.');
        codeNavPushImport(out, node, {
          name: segments[0],
          original: '',
          source: child.text,
          kind: 'python',
        });
      }
    }
    return out;
  }
  if (node.type === 'import_from_statement') {
    const moduleNode = node.childForFieldName('module_name');
    const source = moduleNode ? moduleNode.text : '';
    for (const child of node.namedChildren) {
      if (
        moduleNode &&
        child.startIndex === moduleNode.startIndex &&
        child.endIndex === moduleNode.endIndex
      ) {
        continue;
      }
      if (child.type === 'aliased_import') {
        const nameNode = child.childForFieldName('name');
        const alias = child.childForFieldName('alias');
        if (!nameNode) continue;
        codeNavPushImport(out, node, {
          name: (alias || nameNode).text,
          original: nameNode.text,
          source,
          kind: 'python',
        });
      } else if (child.type === 'dotted_name') {
        const segments = child.text.split('.');
        codeNavPushImport(out, node, {
          name: segments[segments.length - 1],
          original: segments[segments.length - 1],
          source,
          kind: 'python',
        });
      } else if (child.type === 'wildcard_import') {
        codeNavPushImport(out, node, {
          name: '*',
          original: '*',
          source,
          kind: 'python',
        });
      }
    }
    return out;
  }
  return out;
}

function codeNavRustUseEntries(node, out) {
  const walk = (current, base) => {
    if (!current) return;
    if (current.type === 'scoped_use_list') {
      const path = current.childForFieldName('path');
      const full = base
        ? base + '::' + (path ? path.text : '')
        : path
          ? path.text
          : '';
      const list = current.namedChildren.find(
        (child) => child.type === 'use_list'
      );
      walk(list, full);
      return;
    }
    if (current.type === 'use_list') {
      for (const child of current.namedChildren) walk(child, base);
      return;
    }
    if (current.type === 'use_as_clause') {
      const path = current.childForFieldName('path');
      const alias = current.childForFieldName('alias');
      const pathText = path ? path.text : '';
      const full = base ? base + '::' + pathText : pathText;
      const parts = full.split('::');
      const last = parts.pop() || '';
      out.push({
        name: alias ? alias.text : last,
        original: last,
        source: parts.join('::'),
        kind: 'rust',
      });
      return;
    }
    if (current.type === 'identifier') {
      const full = base ? base + '::' + current.text : current.text;
      const parts = full.split('::');
      const last = parts.pop() || '';
      out.push({
        name: last,
        original: last,
        source: parts.join('::'),
        kind: 'rust',
      });
      return;
    }
    if (current.type === 'scoped_identifier') {
      const parts = current.text.split('::');
      const last = parts.pop() || '';
      out.push({
        name: last,
        original: last,
        source: parts.join('::'),
        kind: 'rust',
      });
      return;
    }
    if (
      current.type === 'wildcard_import' ||
      current.type === 'use_wildcard'
    ) {
      out.push({ name: '*', original: '*', source: base || '', kind: 'rust' });
      return;
    }
    for (const child of current.namedChildren) walk(child, base);
  };
  const argument = node.namedChildren[0];
  walk(argument, '');
}

function codeNavRustImports(ctx, node, ancestors) {
  const out = [];
  if (node.type === 'use_declaration') {
    const entries = [];
    codeNavRustUseEntries(node, entries);
    for (const entry of entries) {
      codeNavPushImport(out, node, entry);
    }
  } else if (node.type === 'mod_item') {
    const nameNode = node.childForFieldName('name');
    if (nameNode) {
      codeNavPushImport(out, node, {
        name: nameNode.text,
        original: '',
        source: '',
        kind: 'rust-mod',
        fileHint: nameNode.text,
      });
    }
  }
  return out;
}

function codeNavGoImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_spec') return out;
  const pathNode = node.childForFieldName('path');
  if (!pathNode) return out;
  const source = codeNavStringValue(pathNode);
  const alias = node.childForFieldName('name');
  const parts = source.split('/');
  const local = alias ? alias.text : parts[parts.length - 1];
  codeNavPushImport(out, node, {
    name: local,
    original: '',
    source,
    kind: 'go',
  });
  return out;
}

function codeNavCIncludes(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'preproc_include') return out;
  const pathNode = node.childForFieldName('path');
  if (!pathNode) return out;
  const raw = pathNode.text.trim();
  const system = raw.startsWith('<');
  codeNavPushImport(out, node, {
    name: '',
    source: raw.replace(/^[<"]|[>"]$/g, ''),
    kind: 'include',
    system,
    relativeToDir: !system,
  });
  return out;
}

function codeNavJavaImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_declaration') return out;
  let text = node.text.replace(/^import\s+/, '').replace(/;\s*$/, '').trim();
  const isStatic = /^static\s+/.test(text);
  if (isStatic) text = text.replace(/^static\s+/, '');
  let name = '';
  let source = text;
  if (!text.endsWith('.*')) {
    const parts = text.split('.');
    name = parts.pop() || '';
    source = parts.join('.');
  } else {
    source = text.slice(0, -2);
  }
  codeNavPushImport(out, node, {
    name,
    original: name,
    source,
    kind: isStatic ? 'java-static' : 'java',
  });
  return out;
}

function codeNavCSharpImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'using_directive') return out;
  let text = node.text.replace(/;\s*$/, '').trim();
  text = text.replace(/^(?:global\s+)?using\s+(?:static\s+)?/, '');
  let name = '';
  let source = text;
  if (text.includes('=')) {
    const parts = text.split('=');
    name = parts.shift().trim();
    source = parts.join('=').trim();
  } else {
    const parts = text.split('.');
    name = parts.pop() || '';
    source = parts.join('.');
  }
  codeNavPushImport(out, node, {
    name,
    original: '',
    source,
    kind: 'csharp',
  });
  return out;
}

function codeNavKotlinImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_header') return out;
  let text = node.text.replace(/^import\s+/, '').replace(/;\s*$/, '').trim();
  let name = '';
  let original = '';
  const aliasMatch = text.match(/\s+as\s+([A-Za-z_][\w]*)$/);
  if (aliasMatch) {
    name = aliasMatch[1];
    text = text.slice(0, aliasMatch.index).trim();
    original = text.split('.').pop() || '';
  }
  let source = text;
  if (!text.endsWith('.*') && !name) {
    const parts = text.split('.');
    name = parts.pop() || '';
    source = parts.join('.');
  } else if (text.endsWith('.*')) {
    source = text.slice(0, -2);
  }
  if (!original) original = text.split('.').pop() || '';
  codeNavPushImport(out, node, {
    name,
    original,
    source,
    kind: 'kotlin',
  });
  return out;
}

function codeNavSwiftImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_declaration') return out;
  let text = node.text.replace(/^import\s+/, '').trim();
  text = text.replace(
    /^(?:class|struct|enum|protocol|func|var|let|typealias|actor)\s+/,
    ''
  );
  const parts = text.split('.');
  let name = parts.pop() || '';
  let source = parts.join('.');
  if (!source) source = name;
  codeNavPushImport(out, node, {
    name,
    original: '',
    source,
    kind: 'swift',
  });
  return out;
}

function codeNavPhpImports(ctx, node, ancestors) {
  const out = [];
  if (node.type === 'namespace_use_declaration') {
    const clauses = codeNavDescendants(node, 'namespace_use_clause');
    for (const clause of clauses) {
      let text = clause.text.replace(/;\s*$/, '').trim();
      text = text.replace(/^(?:function|const)\s+/, '');
      const parts = text.split(/\s+as\s+/);
      const source = parts[0].trim();
      const alias = parts.length > 1 ? parts[parts.length - 1].trim() : '';
      const segments = source.split('\\');
      const original = segments[segments.length - 1];
      codeNavPushImport(out, node, {
        name: alias || original,
        original,
        source: segments.slice(0, -1).join('\\'),
        kind: 'php',
      });
    }
    return out;
  }
  if (
    node.type === 'require_expression' ||
    node.type === 'require_once_expression' ||
    node.type === 'include_expression' ||
    node.type === 'include_once_expression'
  ) {
    const stringNode = codeNavFirstDescendant(node, ['string']);
    if (!stringNode) return out;
    const source = codeNavStringValue(stringNode);
    codeNavPushImport(out, node, {
      name: '',
      source,
      kind: 'include',
      relativeToDir: node.text.includes('__DIR__'),
    });
  }
  return out;
}

function codeNavRubyImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'call') return out;
  const nameNode =
    node.childForFieldName('method') ||
    node.childForFieldName('name') ||
    node.namedChildren.find((child) => child.type === 'identifier');
  const functionName = nameNode ? nameNode.text : '';
  if (functionName !== 'require' && functionName !== 'require_relative') {
    return out;
  }
  const stringNode = codeNavFirstDescendant(node, ['string']);
  if (!stringNode) return out;
  codeNavPushImport(out, node, {
    name: '',
    source: codeNavStringValue(stringNode),
    kind: functionName === 'require_relative' ? 'ruby-relative' : 'ruby',
    relativeToDir: functionName === 'require_relative',
  });
  return out;
}

function codeNavBashImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'command') return out;
  const nameNode = node.childForFieldName('name');
  const command = nameNode ? nameNode.text : '';
  if (command !== 'source' && command !== '.') return out;
  const word = node.namedChildren.find((child) => child.type === 'word');
  if (!word) return out;
  codeNavPushImport(out, node, {
    name: '',
    source: codeNavCleanName(word.text, null),
    kind: 'bash',
    relativeToDir: true,
  });
  return out;
}

function codeNavLuaRequireSource(node) {
  let source = '';
  const visit = (current) => {
    if (source) return;
    if (
      current.type === 'call' ||
      current.type === 'function_call'
    ) {
      const functionNode =
        current.childForFieldName('name') || current.namedChildren[0];
      if (functionNode && functionNode.text === 'require') {
        const stringNode = codeNavFirstDescendant(current, ['string']);
        if (stringNode) {
          source = codeNavStringValue(stringNode);
          return;
        }
      }
    }
    for (const child of current.namedChildren) visit(child);
  };
  visit(node);
  return source;
}

function codeNavLuaImports(ctx, node, ancestors) {
  const out = [];
  if (node.type === 'assignment_statement') {
    const list =
      node.namedChildren.find((child) => child.type === 'variable_list') ||
      node.childForFieldName('left');
    const nameNode =
      list &&
      (list.childForFieldName('name') ||
        codeNavFirstDescendant(list, ['identifier']));
    const source = codeNavLuaRequireSource(node);
    if (nameNode && source) {
      codeNavPushImport(out, node, {
        name: nameNode.text,
        original: '',
        source,
        kind: 'lua',
      });
    }
    return out;
  }
  if (node.type === 'call' || node.type === 'function_call') {
    if (
      ancestors.some(
        (ancestor) => ancestor.type === 'assignment_statement'
      )
    ) {
      return out;
    }
    const functionNode =
      node.childForFieldName('name') || node.namedChildren[0];
    if (!functionNode || functionNode.text !== 'require') return out;
    const stringNode = codeNavFirstDescendant(node, ['string']);
    if (stringNode) {
      codeNavPushImport(out, node, {
        name: '',
        source: codeNavStringValue(stringNode),
        kind: 'lua',
      });
    }
  }
  return out;
}

function codeNavScalaImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_declaration') return out;
  const pathNodes = node.namedChildren.filter(
    (child) => child.type === 'identifier'
  );
  const base = pathNodes.map((child) => child.text).join('.');
  const selectors = node.namedChildren.find(
    (child) => child.type === 'namespace_selectors'
  );
  const renamed = node.namedChildren.find(
    (child) => child.type === 'as_renamed_identifier'
  );
  const wildcard = node.namedChildren.find(
    (child) => child.type === 'namespace_wildcard'
  );
  if (selectors) {
    for (const child of selectors.namedChildren) {
      if (child.type !== 'identifier') continue;
      codeNavPushImport(out, node, {
        name: child.text,
        original: child.text,
        source: base,
        kind: 'scala',
      });
    }
    return out;
  }
  if (renamed) {
    const nameNode = renamed.childForFieldName('name');
    const alias = renamed.childForFieldName('alias');
    if (nameNode) {
      codeNavPushImport(out, node, {
        name: (alias || nameNode).text,
        original: nameNode.text,
        source: [base, nameNode.text].filter(Boolean).join('.'),
        kind: 'scala',
      });
    }
    return out;
  }
  if (wildcard) {
    codeNavPushImport(out, node, {
      name: '*',
      original: '*',
      source: base,
      kind: 'scala',
    });
    return out;
  }
  if (pathNodes.length) {
    const last = pathNodes[pathNodes.length - 1];
    codeNavPushImport(out, node, {
      name: last.text,
      original: last.text,
      source: pathNodes
        .slice(0, -1)
        .map((child) => child.text)
        .join('.'),
      kind: 'scala',
    });
  }
  return out;
}

function codeNavCssImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'import_statement') return out;
  const sourceNode = codeNavFirstDescendant(node, ['string_value']);
  if (!sourceNode) return out;
  codeNavPushImport(out, node, {
    name: '',
    source: codeNavStringValue(sourceNode),
    kind: 'css',
    relativeToDir: true,
  });
  return out;
}

function codeNavHtmlImports(ctx, node, ancestors) {
  const out = [];
  if (node.type !== 'element' && node.type !== 'script_element') return out;
  const startTag = node.namedChildren.find(
    (child) => child.type === 'start_tag'
  );
  if (!startTag) return out;
  const tagNode = startTag.namedChildren.find(
    (child) => child.type === 'tag_name'
  );
  if (!tagNode) return out;
  const tag = tagNode.text.toLowerCase();
  if (tag === 'link') {
    const rel = codeNavHtmlAttribute(startTag, 'rel') || '';
    if (!rel.toLowerCase().includes('stylesheet')) return out;
    const href = codeNavHtmlAttribute(startTag, 'href');
    if (href) {
      codeNavPushImport(out, node, {
        name: '',
        source: href,
        kind: 'stylesheet',
        relativeToDir: true,
      });
    }
  } else if (tag === 'script') {
    const src = codeNavHtmlAttribute(startTag, 'src');
    if (src) {
      codeNavPushImport(out, node, {
        name: '',
        source: src,
        kind: 'script',
        relativeToDir: true,
      });
    }
  }
  return out;
}

function codeNavImportsForNode(ctx, node, ancestors) {
  switch (ctx.config.imports) {
    case 'js':
      return codeNavJsImports(ctx, node, ancestors);
    case 'python':
      return codeNavPythonImports(ctx, node, ancestors);
    case 'rust':
      return codeNavRustImports(ctx, node, ancestors);
    case 'go':
      return codeNavGoImports(ctx, node, ancestors);
    case 'include':
      return codeNavCIncludes(ctx, node, ancestors);
    case 'java':
      return codeNavJavaImports(ctx, node, ancestors);
    case 'csharp':
      return codeNavCSharpImports(ctx, node, ancestors);
    case 'kotlin':
      return codeNavKotlinImports(ctx, node, ancestors);
    case 'swift':
      return codeNavSwiftImports(ctx, node, ancestors);
    case 'php':
      return codeNavPhpImports(ctx, node, ancestors);
    case 'ruby':
      return codeNavRubyImports(ctx, node, ancestors);
    case 'bash':
      return codeNavBashImports(ctx, node, ancestors);
    case 'lua':
      return codeNavLuaImports(ctx, node, ancestors);
    case 'scala':
      return codeNavScalaImports(ctx, node, ancestors);
    case 'css':
      return codeNavCssImports(ctx, node, ancestors);
    case 'html':
      return codeNavHtmlImports(ctx, node, ancestors);
    default:
      return [];
  }
}

function codeNavWalkTree(ctx, root) {
  const symbols = [];
  const imports = [];
  let symbolDepth = 0;
  const visit = (node, ancestors) => {
    const created = codeNavSymbolsForNode(ctx, node, ancestors);
    for (const symbol of created) {
      symbol.depth = symbolDepth;
      symbol.index = symbols.length;
      symbols.push(symbol);
    }
    const hasOutline = created.some((symbol) => symbol.outline);
    if (hasOutline) symbolDepth++;
    const importEntries = codeNavImportsForNode(ctx, node, ancestors);
    for (const entry of importEntries) imports.push(entry);
    for (const child of node.namedChildren) {
      ancestors.push(node);
      visit(child, ancestors);
      ancestors.pop();
    }
    if (hasOutline) symbolDepth--;
  };
  visit(root, []);
  imports.sort(
    (left, right) =>
      left.line - right.line || left.column - right.column
  );
  imports.forEach((entry, index) => {
    entry.index = index;
  });
  return {
    symbols,
    imports,
    outline: symbols.filter((symbol) => symbol.outline),
  };
}

async function codeNavBuildIndex(language, source) {
  const config = CODE_NAV_CONFIGS[language];
  if (!config) throw new Error('No navigation grammar for this language');
  if (source.length > CODE_NAV_MAX_CHARS) {
    throw new Error('This file is too large for the outline');
  }
  const runtime = await codeNavParserFor(config.grammar);
  if (!runtime.parser) {
    runtime.parser = new window.TreeSitter.Parser();
    runtime.parser.setLanguage(runtime.language);
  }
  let tree;
  try {
    tree = runtime.parser.parse(source);
  } catch (error) {
    throw new Error('This language could not be parsed');
  }
  if (!tree || !tree.rootNode) throw new Error('The syntax tree is empty');
  try {
    const ctx = {
      language,
      config,
      source,
      lineCount: codeNavLineCount(source),
    };
    return codeNavWalkTree(ctx, tree.rootNode);
  } finally {
    try {
      tree.delete();
    } catch (error) {
      // Cleaning up a tree is best effort.
    }
  }
}

async function codeNavReadTextFile(path, maxBytes) {
  const result = await nativeRequest(
    'read-text-file',
    { path, max: maxBytes || CODE_NAV_FILE_MAX },
    15000
  );
  return String(result.text == null ? '' : result.text);
}

async function codeNavCachedIndex(path, language, text) {
  const key = language + ':' + text.length + ':' + codeNavHash(text);
  const cached = codeNavFileCache.get(path);
  if (cached && cached.key === key) return cached.index;
  const index = await codeNavBuildIndex(language, text);
  codeNavFileCache.set(path, { key, language, index });
  if (codeNavFileCache.size > 160) {
    const oldest = codeNavFileCache.keys().next().value;
    if (oldest !== undefined) codeNavFileCache.delete(oldest);
  }
  return index;
}

async function codeNavListDirectory(path) {
  if (!path) return [];
  if (codeNavDirCache.has(path)) return codeNavDirCache.get(path);
  const entries = await new Promise((resolve) => {
    const id = ++state.projectSeq;
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (!finished) state.projectDirRequests.delete(id);
      finish([]);
    }, 5000);
    state.projectDirRequests.set(id, (list) => {
      finish(Array.isArray(list) ? list : []);
    });
    native.send('list-dir', { id, path });
  });
  codeNavDirCache.set(path, entries);
  return entries;
}

function codeNavProjectRoot() {
  return codeNavNormalizePath(
    (state.project && state.project.root) || state.docProjectRoot || ''
  );
}

function codeNavUnique(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value) continue;
    const normalized = codeNavNormalizePath(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function codeNavJsCandidates(entry, currentPath) {
  const source = String(entry.source || '').trim();
  if (!source) return [];
  const relative =
    source.startsWith('./') ||
    source.startsWith('../') ||
    source.startsWith('.\\') ||
    source.startsWith('..\\') ||
    source.startsWith('/');
  const base = relative
    ? source.startsWith('/')
      ? codeNavNormalizePath(source)
      : codeNavJoin(codeNavDirname(currentPath), source)
    : codeNavJoin(codeNavProjectRoot() || codeNavDirname(currentPath), source);
  const extensions = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'json'];
  const out = [];
  if (/\.[A-Za-z0-9]+$/.test(base)) out.push(base);
  out.push(base);
  for (const extension of extensions) out.push(base + '.' + extension);
  const withoutExtension = base.replace(
    /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i,
    ''
  );
  if (withoutExtension !== base) {
    out.push(withoutExtension);
    for (const extension of extensions) {
      out.push(withoutExtension + '.' + extension);
    }
  }
  for (const extension of extensions) out.push(base + '/index.' + extension);
  return codeNavUnique(out);
}

function codeNavPythonCandidates(entry, currentPath) {
  const source = String(entry.source || '').trim();
  if (!source) return [];
  const dots = (source.match(/^\.+/) || [''])[0].length;
  const rest = source.slice(dots);
  let baseDirectory = codeNavDirname(currentPath);
  const directories = [];
  if (dots) {
    for (let index = 1; index < dots; index++) {
      baseDirectory = codeNavDirname(baseDirectory);
    }
    directories.push(baseDirectory);
  } else {
    directories.push(codeNavDirname(currentPath));
    const root = codeNavProjectRoot();
    if (root) directories.push(root);
  }
  const out = [];
  for (const directory of directories) {
    if (!rest) {
      out.push(codeNavJoin(directory, '__init__.py'));
      continue;
    }
    const base = codeNavJoin(directory, rest.replace(/\./g, '/'));
    out.push(base + '.py', base + '/__init__.py', base + '.pyi', base + '/__init__.pyi');
  }
  return codeNavUnique(out);
}

function codeNavRustModuleDirs(currentPath) {
  const directory = codeNavDirname(currentPath);
  const name = codeNavBasename(currentPath);
  if (name === 'mod.rs' || name === 'lib.rs' || name === 'main.rs') {
    return { selfDir: directory, parentDir: codeNavDirname(directory) };
  }
  const stem = name.replace(/\.rs$/i, '');
  return {
    selfDir: codeNavJoin(directory, stem),
    parentDir: directory,
  };
}

async function codeNavCargoRoot(startDirectory) {
  let directory = codeNavNormalizePath(startDirectory);
  for (let index = 0; index < 9; index++) {
    if (codeNavCargoRootCache.has(directory)) {
      const cached = codeNavCargoRootCache.get(directory);
      if (cached) return cached;
    } else {
      let found = null;
      try {
        await codeNavReadTextFile(codeNavJoin(directory, 'Cargo.toml'), 64 * 1024);
        found = directory;
      } catch (error) {
        found = null;
      }
      codeNavCargoRootCache.set(directory, found);
      if (found) return found;
    }
    const parent = codeNavDirname(directory);
    if (!parent || parent === directory) break;
    directory = parent;
  }
  return null;
}

async function codeNavRustCandidates(entry, currentPath) {
  const out = [];
  if (entry.kind === 'rust-mod') {
    const { selfDir } = codeNavRustModuleDirs(currentPath);
    const name = entry.fileHint || entry.name;
    if (!name) return out;
    out.push(codeNavJoin(selfDir, name + '.rs'));
    out.push(codeNavJoin(selfDir, name + '/mod.rs'));
    return codeNavUnique(out);
  }
  const source = String(entry.source || '').trim();
  if (!source) return out;
  const segments = source.split('::').filter(Boolean);
  if (!segments.length) return out;
  let baseDirectory = '';
  let index = 0;
  if (segments[0] === 'crate') {
    const root =
      (await codeNavCargoRoot(codeNavDirname(currentPath))) ||
      codeNavProjectRoot();
    if (!root) return out;
    baseDirectory = codeNavJoin(root, 'src');
    index = 1;
  } else {
    const dirs = codeNavRustModuleDirs(currentPath);
    if (segments[0] === 'self') {
      baseDirectory = dirs.selfDir;
      index = 1;
    } else if (segments[0] === 'super') {
      baseDirectory = dirs.parentDir;
      index = 1;
      while (segments[index] === 'super') {
        baseDirectory = codeNavDirname(baseDirectory);
        index++;
      }
    } else {
      return out;
    }
  }
  const rest = segments.slice(index);
  if (!rest.length) {
    out.push(baseDirectory + '/lib.rs', baseDirectory + '/main.rs');
    return codeNavUnique(out);
  }
  const base = codeNavJoin(baseDirectory, rest.join('/'));
  out.push(base + '.rs', base + '/mod.rs');
  return codeNavUnique(out);
}

function codeNavWebAssetCandidates(entry, currentPath) {
  const out = [];
  let source = String(entry.source || '').trim();
  source = source.split('#')[0].split('?')[0].trim();
  if (!source) return out;
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(source) ||
    source.startsWith('//')
  ) {
    return out;
  }
  const directory = codeNavDirname(currentPath);
  const root = codeNavProjectRoot();
  if (source.startsWith('/')) {
    const relative = source.replace(/^\/+/, '');
    if (root) out.push(codeNavJoin(root, relative));
    out.push(codeNavJoin(directory, relative));
  } else {
    out.push(codeNavJoin(directory, source));
    if (root && entry.relativeToDir !== true) out.push(codeNavJoin(root, source));
  }
  return codeNavUnique(out);
}

function codeNavLuaCandidates(entry, currentPath) {
  const source = String(entry.source || '').trim();
  if (!source) return [];
  const directories = [codeNavDirname(currentPath)];
  const root = codeNavProjectRoot();
  if (root) directories.push(root);
  const out = [];
  const explicitLua = /\.lua$/i.test(source);
  const modulePath = explicitLua ? source : source.replace(/\./g, '/');
  for (const directory of directories) {
    if (explicitLua) {
      out.push(codeNavJoin(directory, modulePath));
    } else {
      out.push(codeNavJoin(directory, modulePath + '.lua'));
      out.push(codeNavJoin(directory, modulePath + '/init.lua'));
    }
  }
  return codeNavUnique(out);
}

async function codeNavModuleCandidates(entry, language, currentPath) {
  if (!entry) return [];
  const directory = codeNavDirname(currentPath);
  const root = codeNavProjectRoot();
  const out = [];
  const source = String(entry.source || '').trim();
  switch (language) {
    case 'javascript':
    case 'typescript':
    case 'tsx':
      return codeNavJsCandidates(entry, currentPath);
    case 'python':
      return codeNavPythonCandidates(entry, currentPath);
    case 'rust':
      return codeNavRustCandidates(entry, currentPath);
    case 'c':
    case 'cpp':
    case 'objectivec': {
      if (!source || entry.system) return [];
      if (entry.relativeToDir) {
        out.push(codeNavJoin(directory, source.replace(/^\/+/, '')));
      } else if (source.startsWith('/')) {
        out.push(codeNavNormalizePath(source));
      } else {
        out.push(codeNavJoin(directory, source));
        if (root) out.push(codeNavJoin(root, source));
      }
      return codeNavUnique(out);
    }
    case 'php': {
      if (entry.kind !== 'include' || !source) return [];
      if (entry.relativeToDir) {
        out.push(codeNavJoin(directory, source.replace(/^\/+/, '')));
      } else if (source.startsWith('/')) {
        out.push(codeNavNormalizePath(source));
      } else {
        out.push(codeNavJoin(directory, source));
        if (root) out.push(codeNavJoin(root, source));
      }
      return codeNavUnique(out);
    }
    case 'ruby': {
      if (!source) return [];
      const directories = entry.relativeToDir ? [directory] : [directory];
      if (!entry.relativeToDir && root) directories.push(root);
      for (const dir of directories) {
        const base = codeNavJoin(dir, source);
        out.push(base);
        if (!/\.[A-Za-z0-9]+$/.test(base)) out.push(base + '.rb');
      }
      return codeNavUnique(out);
    }
    case 'bash': {
      if (!source || source.includes('$')) return [];
      const directories = [directory];
      if (root) directories.push(root);
      for (const dir of directories) {
        out.push(codeNavJoin(dir, source));
        if (!/\.[A-Za-z0-9]+$/.test(source)) out.push(codeNavJoin(dir, source + '.sh'));
      }
      return codeNavUnique(out);
    }
    case 'lua':
      return codeNavLuaCandidates(entry, currentPath);
    case 'css':
    case 'html':
      return codeNavWebAssetCandidates(entry, currentPath);
    default:
      return [];
  }
}

function codeNavDefinitionVisible(symbol, line) {
  if (
    symbol.kind === 'variable' ||
    symbol.kind === 'param' ||
    symbol.kind === 'field'
  ) {
    return (
      line >= symbol.scopeStartLine && line <= symbol.scopeEndLine
    );
  }
  return true;
}

function codeNavSortByLine(left, right) {
  return left.line - right.line || left.column - right.column;
}

function codeNavFindDefinition(index, word, options) {
  const settings = options || {};
  let candidates = index.symbols.filter((symbol) => symbol.name === word);
  if (!candidates.length) return null;
  if (settings.topLevel) {
    const outline = candidates.filter((symbol) => symbol.outline);
    if (outline.length) candidates = outline;
    const structural = candidates.filter(
      (symbol) =>
        symbol.kind !== 'variable' &&
        symbol.kind !== 'param' &&
        symbol.kind !== 'field'
    );
    if (structural.length) candidates = structural;
  }
  candidates.sort(codeNavSortByLine);
  return candidates[0] || null;
}

function codeNavPickLocal(index, word, caret) {
  let candidates = index.symbols.filter((symbol) => symbol.name === word);
  if (!candidates.length) return null;
  if (caret && Number.isFinite(Number(caret.line))) {
    const line = Number(caret.line);
    const visible = candidates.filter((symbol) =>
      codeNavDefinitionVisible(symbol, line)
    );
    if (visible.length) candidates = visible;
    const column = Number(caret.ch) || 0;
    const before = candidates.filter(
      (symbol) =>
        symbol.line < line ||
        (symbol.line === line && symbol.column <= column)
    );
    if (before.length) {
      before.sort(
        (left, right) =>
          right.line - left.line || right.column - left.column
      );
      return before[0];
    }
    candidates.sort(codeNavSortByLine);
    return candidates[0] || null;
  }
  const outline = candidates.filter((symbol) => symbol.outline);
  if (outline.length) candidates = outline;
  const structural = candidates.filter(
    (symbol) =>
      symbol.kind !== 'variable' &&
      symbol.kind !== 'param' &&
      symbol.kind !== 'field'
  );
  if (structural.length) candidates = structural;
  candidates.sort(codeNavSortByLine);
  return candidates[0] || null;
}

function codeNavShouldScanForImport(entry, language) {
  if (!entry || !entry.source) return true;
  const source = entry.source;
  if (
    language === 'javascript' ||
    language === 'typescript' ||
    language === 'tsx' ||
    language === 'python' ||
    language === 'rust'
  ) {
    if (language === 'rust') {
      return (
        source.startsWith('crate::') ||
        source.startsWith('self::') ||
        source.startsWith('super::')
      );
    }
    if (language === 'python') return false;
    return source.startsWith('.') || source.startsWith('/');
  }
  if (language === 'go') return false;
  return true;
}

async function codeNavScanProject(word, language, options) {
  const settings = options || {};
  const config = CODE_NAV_CONFIGS[language];
  if (!config || !config.fallback) return null;
  const currentPath = state.docPath || '';
  if (!currentPath) return null;
  const currentDir = codeNavDirname(currentPath);
  const root = codeNavProjectRoot();
  const directoryScan = config.fallback === 'directory';
  const base = directoryScan ? currentDir : root || currentDir;
  const maxDepth =
    settings.maxDepth === undefined
      ? directoryScan
        ? language === 'go'
          ? 0
          : 2
        : 4
      : settings.maxDepth;
  const queue = [{ directory: base, depth: 0 }];
  const seenDirs = new Set();
  const candidateFiles = [];
  let directoryCount = 0;
  while (
    queue.length &&
    directoryCount < CODE_NAV_SCAN_DIRS &&
    candidateFiles.length < CODE_NAV_SCAN_FILES
  ) {
    const item = queue.shift();
    if (seenDirs.has(item.directory)) continue;
    seenDirs.add(item.directory);
    directoryCount++;
    let entries = [];
    try {
      entries = await codeNavListDirectory(item.directory);
    } catch (error) {
      continue;
    }
    for (const entry of entries) {
      const path = codeNavNormalizePath(
        entry.path || codeNavJoin(item.directory, entry.name || '')
      );
      if (entry.dir) {
        const name = String(entry.name || codeNavBasename(path)).toLowerCase();
        if (
          item.depth >= maxDepth ||
          name.startsWith('.') ||
          CODE_NAV_SKIP_DIRS.has(name)
        ) {
          continue;
        }
        queue.push({ directory: path, depth: item.depth + 1 });
      } else {
        if (!CODE_NAV_CONFIGS[codeNavLanguageForFile(path, language) || '']) continue;
        candidateFiles.push(path);
      }
    }
  }
  if (!candidateFiles.length) return null;
  const lowerWord = word.toLowerCase();
  candidateFiles.sort((left, right) => {
    const leftName = codeNavBasename(left).toLowerCase();
    const rightName = codeNavBasename(right).toLowerCase();
    const leftMatch = leftName.includes(lowerWord) ? 0 : 1;
    const rightMatch = rightName.includes(lowerWord) ? 0 : 1;
    return leftMatch - rightMatch;
  });
  for (const file of candidateFiles.slice(0, CODE_NAV_SCAN_FILES)) {
    if (codeNavSamePath(file, currentPath)) continue;
    try {
      const text = await codeNavReadTextFile(file, CODE_NAV_FILE_MAX);
      const fileLanguage = codeNavLanguageForFile(file, language);
      if (!fileLanguage || !CODE_NAV_CONFIGS[fileLanguage]) continue;
      const index = await codeNavCachedIndex(file, fileLanguage, text);
      const definition = codeNavFindDefinition(index, word, { topLevel: true });
      if (definition) {
        return {
          path: file,
          line: definition.nameLine,
          column: definition.nameColumn,
          kind: definition.kind,
        };
      }
    } catch (error) {
      // Unreadable or unsupported files are simply skipped.
    }
  }
  return null;
}

async function codeNavResolveImportEntry(entry, language, currentPath) {
  if (!entry) return null;
  const candidates = await codeNavModuleCandidates(entry, language, currentPath);
  let firstExisting = '';
  const lookup = entry.original || entry.name || '';
  const moduleOnly =
    !lookup ||
    lookup === '*' ||
    entry.original === '*' ||
    entry.name === '*';
  for (const candidate of candidates) {
    let text;
    try {
      text = await codeNavReadTextFile(candidate, CODE_NAV_FILE_MAX);
    } catch (error) {
      continue;
    }
    if (!firstExisting) firstExisting = candidate;
    if (moduleOnly) {
      return { path: candidate, line: 0, column: 0 };
    }
    try {
      const fileLanguage = codeNavLanguageForFile(candidate, language);
      if (!fileLanguage) continue;
      const index = await codeNavCachedIndex(candidate, fileLanguage, text);
      let definition = codeNavFindDefinition(index, lookup, { topLevel: true });
      if (!definition && entry.name && entry.name !== lookup) {
        definition = codeNavFindDefinition(index, entry.name, { topLevel: true });
      }
      if (definition) {
        return {
          path: candidate,
          line: definition.nameLine,
          column: definition.nameColumn,
          kind: definition.kind,
        };
      }
    } catch (error) {
      // A module that parses badly can still be opened by its path below.
    }
  }
  if (
    lookup &&
    lookup !== '*' &&
    codeNavShouldScanForImport(entry, language)
  ) {
    const found = await codeNavScanProject(lookup, language);
    if (found) return found;
  }
  if (firstExisting) return { path: firstExisting, line: 0, column: 0 };
  return null;
}

function codeNavIsWordChar(character) {
  if (!character) return false;
  if (/[A-Za-z0-9_$]/.test(character)) return true;
  return character.charCodeAt(0) > 127;
}

function codeNavWordAtText(text, offset) {
  const source = String(text || '');
  let position = Math.max(0, Math.min(source.length, Number(offset) || 0));
  if (
    !codeNavIsWordChar(source[position] || '') &&
    codeNavIsWordChar(source[position - 1] || '')
  ) {
    position--;
  }
  if (!codeNavIsWordChar(source[position] || '')) return null;
  let start = position;
  let end = position + 1;
  while (start > 0 && codeNavIsWordChar(source[start - 1])) start--;
  while (end < source.length && codeNavIsWordChar(source[end])) end++;
  const word = source.slice(start, end);
  return word ? { word, start, end } : null;
}

function codeNavOffsetForPosition(text, line, column) {
  const source = String(text || '');
  const lines = source.split('\n');
  const targetLine = Math.max(0, Math.min(lines.length - 1, Number(line) || 0));
  let offset = 0;
  for (let index = 0; index < targetLine; index++) {
    offset += lines[index].length + 1;
  }
  const targetColumn = Math.max(
    0,
    Math.min(lines[targetLine].length, Number(column) || 0)
  );
  return offset + targetColumn;
}

function codeNavJumpToLocation(target) {
  if (!target) return;
  if (
    state.kind === 'html' &&
    state.mode === 'preview' &&
    !isCodeViewKind(state.kind)
  ) {
    applyMode('edit', { persist: false, notify: false });
  }
  const line = Math.max(0, Number(target.line) || 0);
  const column = Math.max(0, Number(target.column) || 0);
  if (isCodeViewKind(state.kind) && dom.codeInput) {
    const offset = codeNavOffsetForPosition(dom.codeInput.value, line, column);
    dom.codeInput.focus({ preventScroll: true });
    dom.codeInput.setSelectionRange(offset, offset);
    const style = getComputedStyle(dom.codeInput);
    const lineHeight =
      parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.62;
    const paddingTop = parseFloat(style.paddingTop) || 0;
    if (dom.codeScroll) {
      dom.codeScroll.scrollTop = Math.max(
        0,
        paddingTop + line * lineHeight - dom.codeScroll.clientHeight * 0.3
      );
    }
    updateCursor();
    scheduleRevealCodeCaret();
    return;
  }
  if (editor) {
    const cursor = { line, ch: column };
    editor.focus();
    editor.setCursor(cursor);
    editor.scrollIntoView(cursor, 100);
    updateCursor();
  }
}

async function codeNavNavigate(target) {
  if (!target) return;
  const targetPath = target.path ? codeNavNormalizePath(target.path) : '';
  if (targetPath && !codeNavSamePath(targetPath, state.docPath || '')) {
    const pending = {
      path: targetPath,
      line: Math.max(0, Number(target.line) || 0),
      column: Math.max(0, Number(target.column) || 0),
    };
    state.pendingCodeReveal = pending;
    setTimeout(() => {
      if (state.pendingCodeReveal === pending) state.pendingCodeReveal = null;
    }, 15000);
    native.send('open-path', {
      path: targetPath,
      preview: state.workspace ? true : false,
      text: currentText(),
    });
    showToast('Opening ' + codeNavBasename(targetPath), '', 1400);
    return;
  }
  codeNavJumpToLocation(target);
}

async function codeNavCurrentIndex() {
  const language = codeNavLanguageForCurrent();
  if (!language) return null;
  const source = currentText();
  if (source.length > CODE_NAV_MAX_CHARS) return null;
  const key = language + ':' + source.length + ':' + codeNavHash(source);
  if (
    state.codeNavIndex &&
    state.codeNavKey === key &&
    state.codeNavLanguage === language
  ) {
    return state.codeNavIndex;
  }
  const index = await codeNavBuildIndex(language, source);
  state.codeNavIndex = index;
  state.codeNavKey = key;
  state.codeNavLanguage = language;
  state.codeNavError = '';
  if (state.codePanelOpen) renderCodePanel();
  return index;
}

function codeNavCaretFromEditor() {
  if (!editor) return null;
  const cursor = editor.getCursor();
  return { line: cursor.line, ch: cursor.ch };
}

function codeNavWordFromEditor() {
  if (!editor) return null;
  const cursor = editor.getCursor();
  return codeNavWordAtText(
    editor.getValue(),
    editor.indexFromPos(cursor)
  );
}

function codeNavWordFromInput() {
  if (!dom.codeInput) return null;
  return codeNavWordAtText(
    dom.codeInput.value,
    dom.codeInput.selectionStart
  );
}

async function codeNavGoToDefinitionFromWord(wordInfo, options) {
  const settings = options || {};
  if (!wordInfo || !wordInfo.word) {
    showToast('Place the cursor on a symbol', '', 1600);
    return;
  }
  if (state.codeNavResolving) return;
  const language = codeNavLanguageForCurrent();
  if (!language) {
    showToast('No code navigation for this language', '', 1800);
    return;
  }
  let word = wordInfo.word;
  if (language === 'php' && word.startsWith('$')) word = word.slice(1);
  state.codeNavResolving = true;
  try {
    let index;
    try {
      index = await codeNavCurrentIndex();
    } catch (error) {
      showToast(
        'Code navigation is unavailable for this file: ' +
          (error && error.message ? error.message : 'parse error'),
        'error'
      );
      return;
    }
    if (!index) {
      showToast('This file is too large for code navigation', '', 1800);
      return;
    }
    const caret =
      settings.caret ||
      (isCodeViewKind(state.kind) && dom.codeInput
        ? codeCursorFromInput()
        : codeNavCaretFromEditor());
    const currentPath = state.docPath || '';
    const imports = index.imports.filter((entry) => entry.name === word);
    for (const entry of imports) {
      const resolved = await codeNavResolveImportEntry(entry, language, currentPath);
      if (resolved) {
        await codeNavNavigate(resolved);
        return;
      }
    }
    const local = codeNavPickLocal(index, word, caret);
    if (local) {
      await codeNavNavigate({
        line: local.nameLine,
        column: local.nameColumn,
      });
      return;
    }
    const shouldScan =
      !imports.length ||
      imports.some((entry) => codeNavShouldScanForImport(entry, language));
    const scanned = shouldScan
      ? await codeNavScanProject(word, language)
      : null;
    if (scanned) {
      await codeNavNavigate(scanned);
      return;
    }
    if (imports.length) {
      showToast(
        'Definition not found for “' + word + '”; the import is external',
        'error'
      );
    } else {
      showToast('Definition not found for “' + word + '”', 'error');
    }
  } finally {
    state.codeNavResolving = false;
  }
}

function codeNavGoToDefinitionAtCaret() {
  const wordInfo =
    isCodeViewKind(state.kind) && dom.codeInput
      ? codeNavWordFromInput()
      : codeNavWordFromEditor();
  codeNavGoToDefinitionFromWord(wordInfo, {
    caret:
      isCodeViewKind(state.kind) && dom.codeInput
        ? codeCursorFromInput()
        : codeNavCaretFromEditor(),
  });
}

function codeNavGoToDefinitionFromEditor(cm) {
  if (!cm) return;
  const cursor = cm.getCursor();
  const wordInfo = codeNavWordAtText(
    cm.getValue(),
    cm.indexFromPos(cursor)
  );
  codeNavGoToDefinitionFromWord(wordInfo, {
    caret: { line: cursor.line, ch: cursor.ch },
  });
}

async function codeNavFollowImport(entry) {
  if (!entry) return;
  const language = codeNavLanguageForCurrent();
  if (!language) return;
  const currentPath = state.docPath || '';
  if (entry.name && entry.name !== '*') {
    const resolved = await codeNavResolveImportEntry(entry, language, currentPath);
    if (resolved) {
      await codeNavNavigate(resolved);
      return;
    }
    showToast(
      'Definition not found for “' + entry.name + '”' +
        (entry.source ? ' in ' + entry.source : ''),
      'error'
    );
    return;
  }
  const candidates = await codeNavModuleCandidates(entry, language, currentPath);
  for (const candidate of candidates) {
    try {
      await codeNavReadTextFile(candidate, CODE_NAV_FILE_MAX);
      await codeNavNavigate({ path: candidate, line: 0, column: 0 });
      return;
    } catch (error) {
      // Try the next path.
    }
  }
  showToast(
    'Could not open ' + (entry.source || 'the imported file'),
    'error'
  );
}

let codeNavRefreshTimer = null;

function codeNavSupported() {
  return (
    !!state.hasDoc &&
    (isCodeViewKind(state.kind) || state.kind === 'html') &&
    !!codeNavLanguageForCurrent()
  );
}

function codeNavSyncUI() {
  const available = codeNavSupported();
  if (dom.codeNavBtn) {
    dom.codeNavBtn.hidden = !available;
    dom.codeNavBtn.setAttribute(
      'aria-pressed',
      String(!!state.codePanelOpen && available)
    );
    dom.codeNavBtn.classList.toggle(
      'is-active',
      !!(state.codePanelOpen && available)
    );
  }
  if (dom.codePanel) {
    dom.codePanel.hidden = !(state.codePanelOpen && available);
  }
}

const CODE_NAV_KIND_GLYPHS = {
  function: 'ƒ',
  method: 'ƒ',
  constructor: 'ƒ',
  destructor: '~',
  class: 'C',
  interface: 'I',
  type: 'T',
  enum: 'E',
  'enum-member': 'E',
  struct: 'S',
  union: 'U',
  trait: 'T',
  impl: 'I',
  module: 'M',
  namespace: 'N',
  macro: 'm',
  const: 'c',
  constant: 'c',
  variable: 'v',
  field: 'f',
  property: 'p',
  param: 'p',
  variant: 'V',
  record: 'R',
  object: 'O',
  extension: 'E',
  protocol: 'P',
  annotation: 'A',
  delegate: 'D',
  selector: '#',
  media: '@',
  keyframes: '@',
  key: 'k',
  table: 't',
  heading: 'H',
  title: 'T',
  anchor: 'a',
  element: 'E',
  import: '↗',
};

function codeNavKindGlyph(kind) {
  return CODE_NAV_KIND_GLYPHS[kind] || '·';
}

function codeNavAppendRow(list, text, source, glyph, meta, className) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'code-nav-row' + (className ? ' ' + className : '');
  const glyphNode = document.createElement('span');
  glyphNode.className = 'code-nav-glyph';
  glyphNode.setAttribute('aria-hidden', 'true');
  glyphNode.textContent = glyph;
  const textNode = document.createElement('span');
  textNode.className = 'code-nav-text';
  const nameNode = document.createElement('span');
  nameNode.className = 'code-nav-name';
  nameNode.textContent = text;
  textNode.appendChild(nameNode);
  if (source) {
    const sourceNode = document.createElement('span');
    sourceNode.className = 'code-nav-source';
    sourceNode.textContent = source;
    textNode.appendChild(sourceNode);
  }
  const metaNode = document.createElement('span');
  metaNode.className = 'code-nav-meta';
  metaNode.textContent = meta || '';
  row.appendChild(glyphNode);
  row.appendChild(textNode);
  if (meta) row.appendChild(metaNode);
  list.appendChild(row);
  return row;
}

function renderCodePanel() {
  if (!dom.codePanel) return;
  const available = codeNavSupported();
  dom.codePanel.hidden = !(state.codePanelOpen && available);
  codeNavSyncUI();
  if (!state.codePanelOpen || !available) return;
  const index = state.codeNavIndex;
  const outline = index ? index.outline : [];
  const imports = index ? index.imports : [];
  if (dom.codePanelTabOutline) {
    dom.codePanelTabOutline.setAttribute(
      'aria-selected',
      String(state.codePanelTab === 'outline')
    );
  }
  if (dom.codePanelTabImports) {
    dom.codePanelTabImports.setAttribute(
      'aria-selected',
      String(state.codePanelTab === 'imports')
    );
  }
  if (dom.codePanelCount) {
    if (state.codeNavLoading && !index) dom.codePanelCount.textContent = 'Analyzing…';
    else if (state.codeNavError) dom.codePanelCount.textContent = 'Unavailable';
    else if (index) {
      dom.codePanelCount.textContent =
        outline.length +
        (outline.length === 1 ? ' symbol' : ' symbols') +
        ' · ' +
        imports.length +
        (imports.length === 1 ? ' import' : ' imports');
    } else {
      dom.codePanelCount.textContent = '';
    }
  }
  if (!dom.codePanelList) return;
  const list = dom.codePanelList;
  list.textContent = '';
  const empty = (message) => {
    const node = document.createElement('div');
    node.className = 'code-nav-empty';
    node.textContent = message;
    list.appendChild(node);
  };
  if (state.codeNavError) {
    empty(state.codeNavError);
    return;
  }
  if (state.codeNavLoading && !index) {
    empty('Analyzing symbols…');
    return;
  }
  if (!index) {
    empty('Open a code file to see its outline.');
    return;
  }
  const query = state.codePanelFilter.trim().toLowerCase();
  if (state.codePanelTab === 'imports') {
    const visible = imports.filter((entry) => {
      if (!query) return true;
      return (
        entry.name.toLowerCase().includes(query) ||
        entry.source.toLowerCase().includes(query) ||
        entry.kind.toLowerCase().includes(query)
      );
    });
    if (!visible.length) {
      empty(query ? 'No matching imports.' : 'No imports found.');
      return;
    }
    for (const entry of visible) {
      const named = entry.name && entry.name !== '*';
      const text = named ? entry.name : entry.source || entry.kind;
      const source = named
        ? entry.source || entry.kind
        : entry.kind + (entry.system ? ' · system' : '');
      const row = codeNavAppendRow(
        list,
        text,
        source,
        '↗',
        'L' + (entry.line + 1),
        'code-nav-import'
      );
      row.dataset.importIndex = String(entry.index);
      row.title =
        entry.kind +
        (entry.source ? ' · ' + entry.source : '') +
        ' · line ' +
        (entry.line + 1);
    }
    return;
  }
  const visible = outline.filter(
    (symbol) =>
      !query ||
      symbol.name.toLowerCase().includes(query) ||
      symbol.kind.toLowerCase().includes(query)
  );
  if (!visible.length) {
    empty(query ? 'No matching symbols.' : 'No symbols found.');
    return;
  }
  for (const symbol of visible) {
    const row = codeNavAppendRow(
      list,
      symbol.name,
      '',
      codeNavKindGlyph(symbol.kind),
      'L' + (symbol.line + 1),
      'code-nav-symbol'
    );
    row.dataset.symbolIndex = String(symbol.index);
    row.style.paddingLeft = 8 + Math.min(6, symbol.depth || 0) * 12 + 'px';
    row.title = symbol.kind + ' · ' + symbol.detail;
  }
}

async function codeNavRefresh(force) {
  if (!codeNavSupported()) {
    state.codeNavLoading = false;
    codeNavSyncUI();
    return;
  }
  const language = codeNavLanguageForCurrent();
  if (!language) return;
  const source = currentText();
  const key = language + ':' + source.length + ':' + codeNavHash(source);
  if (
    !force &&
    state.codeNavIndex &&
    state.codeNavKey === key &&
    state.codeNavLanguage === language
  ) {
    renderCodePanel();
    return;
  }
  const token = ++state.codeNavSeq;
  state.codeNavLanguage = language;
  state.codeNavLoading = true;
  state.codeNavError = '';
  if (state.codePanelOpen) renderCodePanel();
  try {
    const index = await codeNavBuildIndex(language, source);
    if (token !== state.codeNavSeq) return;
    state.codeNavIndex = index;
    state.codeNavKey = key;
    state.codeNavLanguage = language;
    state.codeNavLoading = false;
    state.codeNavError = '';
  } catch (error) {
    if (token !== state.codeNavSeq) return;
    state.codeNavIndex = null;
    state.codeNavKey = key;
    state.codeNavLanguage = language;
    state.codeNavLoading = false;
    state.codeNavError =
      error && error.message ? error.message : 'Outline unavailable';
  }
  if (token === state.codeNavSeq && state.codePanelOpen) renderCodePanel();
}

function scheduleCodeNavRefresh(force) {
  if (!state.codePanelOpen) return;
  clearTimeout(codeNavRefreshTimer);
  codeNavRefreshTimer = null;
  if (force) {
    codeNavRefresh(true);
    return;
  }
  codeNavRefreshTimer = setTimeout(() => {
    codeNavRefreshTimer = null;
    codeNavRefresh(false);
  }, 260);
}

function setCodePanelOpen(open) {
  const next = !!open && codeNavSupported();
  state.codePanelOpen = next;
  if (next && state.footnotePanelOpen) {
    state.footnotePanelOpen = false;
    renderFootnotesPanel();
  }
  if (next && dom.codePanelFilter) {
    dom.codePanelFilter.value = state.codePanelFilter;
  }
  codeNavSyncUI();
  if (next) codeNavRefresh(false);
  else renderCodePanel();
}

function codeNavTakePendingReveal(path) {
  const pending = state.pendingCodeReveal;
  if (!pending) return null;
  if (!path) return null;
  if (!codeNavSamePath(pending.path, path)) return null;
  state.pendingCodeReveal = null;
  return pending;
}

function codeNavResetDocumentState() {
  state.codeNavIndex = null;
  state.codeNavKey = '';
  state.codeNavError = '';
  state.codeNavLoading = false;
  state.codeNavSeq++;
  clearTimeout(codeNavRefreshTimer);
  codeNavRefreshTimer = null;
}

function setupCodeNavPanel() {
  if (!dom.codeNavBtn) return;
  dom.codeNavBtn.addEventListener('click', () => {
    setCodePanelOpen(!state.codePanelOpen);
  });
  if (dom.codePanelClose) {
    dom.codePanelClose.addEventListener('click', () => {
      setCodePanelOpen(false);
      if (isCodeViewKind(state.kind) && dom.codeInput) dom.codeInput.focus();
      else if (editor) editor.focus();
    });
  }
  if (dom.codePanelTabOutline) {
    dom.codePanelTabOutline.addEventListener('click', () => {
      state.codePanelTab = 'outline';
      renderCodePanel();
    });
  }
  if (dom.codePanelTabImports) {
    dom.codePanelTabImports.addEventListener('click', () => {
      state.codePanelTab = 'imports';
      renderCodePanel();
    });
  }
  if (dom.codePanelFilter) {
    dom.codePanelFilter.addEventListener('input', () => {
      state.codePanelFilter = dom.codePanelFilter.value;
      renderCodePanel();
    });
  }
  if (dom.codePanelList) {
    dom.codePanelList.addEventListener('click', (event) => {
      const row = event.target.closest('.code-nav-row');
      if (!row || !state.codeNavIndex) return;
      if (row.dataset.symbolIndex !== undefined) {
        const symbol = state.codeNavIndex.symbols[Number(row.dataset.symbolIndex)];
        if (symbol) {
          codeNavJumpToLocation({
            line: symbol.nameLine,
            column: symbol.nameColumn,
          });
        }
        return;
      }
      if (row.dataset.importIndex !== undefined) {
        const entry = state.codeNavIndex.imports[Number(row.dataset.importIndex)];
        if (entry) codeNavFollowImport(entry);
      }
    });
  }
  if (dom.codePanel) {
    dom.codePanel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.codePanelOpen) return;
      event.preventDefault();
      setCodePanelOpen(false);
      if (isCodeViewKind(state.kind) && dom.codeInput) dom.codeInput.focus();
      else if (editor) editor.focus();
    });
  }
}


const DOC_TYPE_OPTIONS = ['markdown', 'text', 'html', 'csv', 'todo', 'dot'];

// The document type is editable only while a new document is still backed by
// its extensionless draft. Saved files take their type from the extension.
function syncDocTypeControl() {
  if (!dom.docTypeWrap || !dom.statusRead) return;
  const available = state.hasDoc && state.kind !== 'code';
  dom.docTypeWrap.hidden = !available;
  const selectable =
    available && !state.docPath && DOC_TYPE_OPTIONS.includes(state.kind);
  dom.statusRead.disabled = !selectable;
  dom.statusRead.title = selectable
    ? 'Document type — you can change it until the file is saved'
    : 'Document type';
  if (!selectable) setDocTypeMenuOpen(false);
  if (dom.docTypeMenu) {
    dom.docTypeMenu.querySelectorAll('[data-doc-kind]').forEach((button) => {
      button.setAttribute(
        'aria-selected',
        String(button.dataset.docKind === state.kind)
      );
    });
  }
}

function setDocTypeMenuOpen(open) {
  if (!dom.docTypeMenu) return;
  const canOpen = !!open && !!dom.statusRead && !dom.statusRead.disabled;
  dom.docTypeMenu.hidden = !canOpen;
  if (dom.statusRead) {
    dom.statusRead.setAttribute('aria-expanded', String(canOpen));
  }
  if (canOpen) positionStatusMenu(dom.docTypeMenu, dom.docTypeWrap);
}

function syncEncodingMenu() {
  if (dom.codeEncodingLabel) {
    dom.codeEncodingLabel.textContent = encodingLabel(state.codeEncoding);
  }
  if (dom.codeEncodingMenu) {
    dom.codeEncodingMenu.querySelectorAll('[data-encoding]').forEach((button) => {
      button.setAttribute(
        'aria-selected',
        String(button.dataset.encoding === state.codeEncoding)
      );
    });
  }
}

function setEncodingMenuOpen(open) {
  if (!dom.codeEncodingMenu) return;
  if (!open) {
    dom.codeEncodingMenu.hidden = true;
    if (dom.codeEncoding) {
      dom.codeEncoding.setAttribute('aria-expanded', 'false');
    }
    return;
  }
  dom.codeEncodingMenu.hidden = false;
  dom.codeEncodingMenu.style.left = '0px';
  if (dom.codeEncodingWrap) {
    const wrap = dom.codeEncodingWrap.getBoundingClientRect();
    const width = dom.codeEncodingMenu.offsetWidth;
    const viewport = window.innerWidth;
    let left = 0;
    if (wrap.left + width > viewport - 8) {
      left = viewport - 8 - width - wrap.left;
    }
    if (wrap.left + left < 8) {
      left = 8 - wrap.left;
    }
    dom.codeEncodingMenu.style.left = left + 'px';
  }
  if (dom.codeEncoding) {
    dom.codeEncoding.setAttribute('aria-expanded', 'true');
  }
}

function codeLanguageLabel(language) {
  const labels = {
    'application/graphql': 'GraphQL',
    'text/javascript': 'JavaScript',
    'text/jsx': 'JSX',
    'application/typescript': 'TypeScript',
    'application/json': 'JSON',
    'text/html': 'HTML',
    'application/xml': 'XML',
    'text/css': 'CSS',
    'text/x-python': 'Python',
    'text/x-rustsrc': 'Rust',
    'text/x-go': 'Go',
    'text/x-csrc': 'C',
    'text/x-c++src': 'C++',
    'text/x-objectivec': 'Objective-C',
    'text/x-csharp': 'C#',
    'text/x-java': 'Java',
    'text/x-kotlin': 'Kotlin',
    'text/x-scala': 'Scala',
    'text/x-swift': 'Swift',
    'application/x-httpd-php': 'PHP',
    'text/x-ruby': 'Ruby',
    'text/x-perl': 'Perl',
    'text/x-lua': 'Lua',
    'text/x-sh': 'Shell',
    'text/x-powershell': 'PowerShell',
    'text/x-groovy': 'Groovy',
    'text/x-sql': 'SQL',
    'text/x-dart': 'Dart',
    'text/x-elixir': 'Elixir',
    'text/x-erlang': 'Erlang',
    'text/x-haskell': 'Haskell',
    'text/x-clojure': 'Clojure',
    'text/x-fsharp': 'F#',
    'text/x-ocaml': 'OCaml',
    'text/x-julia': 'Julia',
    'text/x-rsrc': 'R',
    'text/x-matlab': 'MATLAB',
    'text/x-fortran': 'Fortran',
    'text/x-delphi': 'Delphi / Object Pascal',
    'text/x-vbnet': 'Visual Basic .NET',
    'text/x-nim': 'Nim',
    'text/x-d': 'D',
    'text/x-x86asm': 'Assembly (x86)',
    'text/x-armasm': 'Assembly (ARM)',
    'text/x-wasm': 'WebAssembly',
    'text/x-yaml': 'YAML',
    'text/x-toml': 'TOML',
    'text/x-properties': 'Properties',
    'text/x-diff': 'Diff',
    'text/x-makefile': 'Makefile',
    'text/x-cmake': 'CMake',
    'text/x-gradle': 'Gradle',
    'text/x-dockerfile': 'Dockerfile',
    'text/x-protobuf': 'Protocol Buffers',
    'text/x-nix': 'Nix',
  };
  return labels[language] || 'Text';
}

function encodingLabel(encoding) {
  const labels = {
    'utf-8': 'UTF-8',
    'utf-8-bom': 'UTF-8 BOM',
    'utf-16le': 'UTF-16 LE',
    'utf-16be': 'UTF-16 BE',
    latin1: 'ISO-8859-1',
  };
  return labels[encoding] || 'UTF-8';
}

function setDocumentKind(kind) {
  closeTodoDatePicker(false);
  const next =
    kind === 'csv'
      ? 'csv'
      : kind === 'todo'
        ? 'todo'
        : kind === 'dot'
          ? 'dot'
          : kind === 'code'
            ? 'code'
            : kind === 'text'
              ? 'text'
              : kind === 'binary'
                ? 'binary'
                : kind === 'html'
                  ? 'html'
                  : kind === 'pdf'
                    ? 'pdf'
                    : kind === 'epub'
                      ? 'epub'
                      : kind === 'cbz'
                        ? 'cbz'
                        : 'markdown';
  state.kind = next;
  invalidatePreviewSourceAnchors();
  if (next !== 'markdown') {
    hideEditorCompletion();
    markdownDiagnostics = [];
    clearDiagnosticMarks();
  }
  const isCsv = next === 'csv';
  const isTodo = next === 'todo';
  const isDot = next === 'dot';
  const isCode = next === 'code';
  const isText = next === 'text';
  const isCodeView = isCode || isText;
  const isBinary = next === 'binary';
  const isHtml = next === 'html';
  const isReader = isReaderKind(next);
  if (!isHtml) state.runScripts = false;
  if (next !== 'markdown' && state.previewSearch && state.previewSearch.open) {
    closePreviewSearch();
  }
  if ((isCodeView || isBinary || isReader) && state.editorSearch && state.editorSearch.open) {
    closeEditorSearch();
  }
  if (next !== 'binary' && dom.byteEditor && !dom.byteEditor.hidden) {
    closeByteEditor();
  }
  if (!isBinary && state.binaryObserver) {
    state.binaryObserver.disconnect();
    state.binaryObserver = null;
  }
  if (!isBinary) state.binaryDom = null;
  if (!isDot) {
    cleanupDotNetwork();
    dotCurrent = null;
  }
  state.csvStats = null;
  state.csvSort = null;
  state.csvActiveColumn = null;
  state.pendingCsvFilterFocus = null;
  clearCsvFilters();
  clearCsvSelection();
  state.chartX = 'row';
  if (dom.chartOverlay && !dom.chartOverlay.hidden) closeCsvChart();
  document.body.classList.toggle('document-csv', isCsv);
  document.body.classList.toggle('document-todo', isTodo);
  document.body.classList.toggle('document-dot', isDot);
  document.body.classList.toggle('document-code', isCode);
  document.body.classList.toggle('document-text', isText);
  document.body.classList.toggle('document-binary', isBinary);
  document.body.classList.toggle('document-image', !!state.image);
  document.body.classList.toggle('document-html', isHtml);
  document.body.classList.toggle('document-pdf', next === 'pdf');
  document.body.classList.toggle('document-epub', next === 'epub');
  document.body.classList.toggle('document-cbz', next === 'cbz');
  if (dom.binaryControls) dom.binaryControls.hidden = !isBinary;
  if (isBinary && dom.binaryOffsetInput) {
    dom.binaryOffsetInput.value = String(state.binary ? state.binary.offset : 0);
  }

  if (editor) {
    if (!isCodeView) {
      editor.setOption(
        'mode',
        next === 'markdown' ? MARKDOWN_MODE : next === 'html' ? HTML_MODE : null
      );
      editor.setOption('lineWrapping', !isCsv);
      editor.setOption(
        'autoCloseBrackets',
        next === 'markdown' ? MARKDOWN_AUTO_CLOSE : true
      );
      editor.setOption(
        'extraKeys',
        isCsv
          ? CSV_EXTRA_KEYS
          : isTodo
            ? TODO_EXTRA_KEYS
            : isDot
              ? DOT_EXTRA_KEYS
              : isHtml
                ? HTML_EXTRA_KEYS
                : MARKDOWN_EXTRA_KEYS
      );
    }
    editor.refresh();
  }
  if (dom.codeEditor) dom.codeEditor.hidden = !isCodeView;
  document.body.classList.toggle('code-wrap-on', isCodeView && !!state.codeWrap);

  if (dom.csvSettingsBtn) dom.csvSettingsBtn.hidden = !isCsv;
  syncCsvFilterButton();
  if (!isCsv) {
    closeCsvPanel();
    if (dom.previewPane) dom.previewPane.scrollLeft = 0;
  }
  if (!isTodo) {
    state.todoEntries = [];
    state.todoDom = null;
    state.todoFocusLine = null;
    if (state.todoCollapsed) state.todoCollapsed.clear();
  }
  if (!isDot) closeDotPanels();
  syncDotControls();
  updateCodeControls();
  if (isCodeView) {
    renderCodeHighlight();
    ensureCodeHighlighter();
  }
  updateRunScriptsUI();
  updateCompanionUI();
  updateStats();
}

// Live type switches can cross between the CodeMirror editor and the
// line-numbered text/code editor. Move the current text across and restore a
// sensible view mode; loadDocument has its own content and mode pipeline.
function switchDocumentKind(kind) {
  const previousKind = state.kind;
  const previousCodeView = isCodeViewKind(previousKind);
  const nextCodeView = isCodeViewKind(kind);
  const text = previousCodeView !== nextCodeView ? currentText() : null;
  if (kind === 'text') state.codeLanguage = 'text';
  setDocumentKind(kind);
  if (text !== null) {
    if (nextCodeView) {
      setCodeValue(text, false, null, 0);
    } else if (editor) {
      editor.setValue(text);
      editor.clearHistory();
    }
  }
  if (nextCodeView && !previousCodeView) {
    state.modeBeforeCode = state.mode;
    applyMode('edit', { persist: false, notify: false });
  } else if (!nextCodeView && previousCodeView && state.modeBeforeCode) {
    const restore = state.modeBeforeCode;
    state.modeBeforeCode = null;
    applyMode(restore, { persist: false, notify: false });
  }
  updateStats();
}

function updateCursor() {
  if (!dom.statusPos) return;
  if (isCodeViewKind(state.kind) && dom.codeInput) {
    const position = codeCursorFromInput();
    dom.statusPos.textContent = `Ln ${position.line + 1}, Col ${position.ch + 1}`;
    return;
  }
  if (!editor) return;
  const c = editor.getCursor();
  dom.statusPos.textContent = `Ln ${c.line + 1}, Col ${c.ch + 1}`;
}

function updateStatusDocName() {
  if (!dom.statusDocName) return;
  const name = state.hasDoc ? (state.docName || 'Untitled') : '';
  dom.statusDocName.textContent = name;
  dom.statusDocName.title = state.docPath || state.draftPath || name;
  dom.statusDocName.hidden = !name;
}

function updateDirtyUI() {
  const dirty = !!(state.hasDoc && state.dirty);
  dom.statusDirty.hidden = !dirty;
  updateStatusDocName();
}

let dirtyTimer = null;
function scheduleDirtyCheck() {
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(() => {
    if (!state.hasDoc) return;
    const dirty = currentText() !== state.savedText;
    if (dirty !== state.dirty) {
      state.dirty = dirty;
      updateDirtyUI();
    }
    native.send('changed', {
      dirty: state.dirty,
      words: dom.statusStats ? dom.statusStats.textContent : '',
    });
    if (state.dirty) scheduleAutosave();
    else cancelAutosave();
  }, 300);
}

/* Autosave ---------------------------------------------------------- */
let autosaveTimer = null;

function autosaveEnabled() {
  return state.autosave !== false;
}

function cancelAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
}

function scheduleAutosave() {
  cancelAutosave();
  if (!state.hasDoc || !(state.docPath || state.draftPath) || !state.dirty) return;
  if (!state.draftPath && !autosaveEnabled()) return;
  // Drafts are backed up as soon as the dirty check settles; real files keep
  // the normal one-second autosave delay.
  const delay = state.draftPath ? 0 : AUTOSAVE_DELAY;
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null;
    if (!state.hasDoc || !(state.docPath || state.draftPath) || !state.dirty) return;
    if (!state.draftPath && !autosaveEnabled()) return;
    native.send('autosave-request');
  }, delay);
}

// Todo list edits are flushed right away instead of waiting for the autosave
// timer. Keep the status bar quiet while the immediate save is in flight.
function requestImmediateTodoSave() {
  if (state.kind !== 'todo' || !editor || !state.hasDoc) return;
  clearTimeout(dirtyTimer);
  const dirty = currentText() !== state.savedText;
  state.dirty = dirty;
  const words = dom.statusStats ? dom.statusStats.textContent : '';
  native.send('changed', { dirty, words });
  if (!dirty) {
    cancelAutosave();
    updateDirtyUI();
    return;
  }
  if (state.draftPath || (state.docPath && autosaveEnabled())) {
    cancelAutosave();
    if (dom.statusDirty) dom.statusDirty.hidden = true;
    native.send('autosave-request');
    window.setTimeout(() => {
      if (state.kind === 'todo' && state.dirty) updateDirtyUI();
    }, 1200);
  } else {
    updateDirtyUI();
    scheduleAutosave();
  }
}

/* ------------------------------------------------------------------ *
 * Editor
 * ------------------------------------------------------------------ */
function wrapSelection(cm, before, after) {
  const sel = cm.getSelection();
  const from = cm.getCursor('from');
  if (sel) {
    cm.replaceSelection(before + sel + (after == null ? before : after));
    cm.setSelection(
      { line: from.line, ch: from.ch + before.length },
      { line: from.line, ch: from.ch + before.length + sel.length }
    );
  } else {
    cm.replaceSelection(before + (after == null ? before : after));
    cm.setCursor(from.line, from.ch + before.length);
  }
  cm.focus();
}

function insertLink(cm) {
  const sel = cm.getSelection() || 'text';
  const insert = '[' + sel + '](url)';
  cm.replaceSelection(insert);
  const cursor = cm.getCursor();
  const urlStart = cursor.ch - 4;
  if (urlStart >= 0 && insert.indexOf('\n') === -1) {
    cm.setSelection({ line: cursor.line, ch: urlStart }, { line: cursor.line, ch: urlStart + 3 });
  }
  cm.focus();
}

function handleEnter(cm) {
  const selections = cm.listSelections();
  if (selections.length !== 1 || !selections[0].empty()) return CodeMirror.Pass;
  const cur = cm.getCursor();
  const line = cm.getLine(cur.line);
  if (cur.ch !== line.length) return CodeMirror.Pass;
  const before = line.slice(0, cur.ch);

  const list = before.match(/^(\s*)(?:([-*+])|(\d+)([.)]))\s+(?:(\[[ xX]\])\s+)?/);
  if (!list) {
    const quote = before.match(/^(\s*(?:>\s?)+)/);
    if (quote) {
      const content = before.slice(quote[1].length);
      if (!content.trim()) {
        cm.replaceRange('', { line: cur.line, ch: 0 }, { line: cur.line, ch: before.length });
        return;
      }
      cm.replaceSelection('\n' + quote[1]);
      return;
    }
    return CodeMirror.Pass;
  }

  const indent = list[1];
  const bullet = list[2];
  const number = list[3];
  const punct = list[4];
  const task = list[5];
  const content = before.slice(list[0].length);
  const marker = bullet || (number ? `${parseInt(number, 10) + 1}${punct}` : null);
  if (!marker) return CodeMirror.Pass;

  if (!content.trim()) {
    // Empty list item: remove the marker instead of continuing the list.
    cm.replaceRange(indent, { line: cur.line, ch: 0 }, { line: cur.line, ch: before.length });
    return;
  }

  let prefix = indent + marker + ' ';
  if (task) prefix += '[ ] ';
  cm.replaceSelection('\n' + prefix);
  return undefined;
}

const MARKDOWN_MODE = { name: 'markdown', highlightFormatting: true };
const HTML_MODE = { name: 'xml', htmlMode: true };

// Markdown formatting characters behave like opening/closing pairs in the
// editor. The closebrackets addon also wraps a non-empty selection in the
// pair, so typing *, _, ~, ` or $ with text selected formats that text instead
// of replacing it. The other pairs are CodeMirror's defaults.
const MARKDOWN_AUTO_CLOSE = {
  // The Markdown mode ships its own closeBrackets string; override it so the
  // extra formatting pairs below are used.
  override: true,
  pairs: "()[]{}''\"\"**~~__``$$",
  closeBefore: ")]}'\";:>",
  triples: '',
  explode: '[]{}',
};

const MARKDOWN_EXTRA_KEYS = {
  Enter: (cm) => {
    if (handleEditorCompletionKey('Enter')) return;
    return handleEnter(cm);
  },
  Tab: (cm) => {
    if (handleEditorCompletionKey('Tab')) return;
    cm.execCommand('indentMore');
  },
  'Shift-Tab': (cm) => cm.execCommand('indentLess'),
  Up: (cm) => {
    if (handleEditorCompletionKey('Up')) return;
    return CodeMirror.Pass;
  },
  Down: (cm) => {
    if (handleEditorCompletionKey('Down')) return;
    return CodeMirror.Pass;
  },
  Esc: (cm) => {
    if (handleEditorCompletionKey('Esc')) return;
    return CodeMirror.Pass;
  },
  'Ctrl-Space': () => updateEditorCompletion(true),
  'Ctrl-B': (cm) => wrapSelection(cm, '**'),
  'Ctrl-I': (cm) => wrapSelection(cm, '*'),
  'Ctrl-K': (cm) => insertLink(cm),
  'Cmd-B': (cm) => wrapSelection(cm, '**'),
  'Cmd-I': (cm) => wrapSelection(cm, '*'),
  'Cmd-K': (cm) => insertLink(cm),
};

const CSV_EXTRA_KEYS = {
  Tab: (cm) => cm.execCommand('indentMore'),
  'Shift-Tab': (cm) => cm.execCommand('indentLess'),
};

const TODO_EXTRA_KEYS = {
  Tab: (cm) => cm.execCommand('indentMore'),
  'Shift-Tab': (cm) => cm.execCommand('indentLess'),
};

const DOT_EXTRA_KEYS = {
  Tab: (cm) => cm.execCommand('indentMore'),
  'Shift-Tab': (cm) => cm.execCommand('indentLess'),
};

const HTML_EXTRA_KEYS = {
  Tab: (cm) => cm.execCommand('indentMore'),
  'Shift-Tab': (cm) => cm.execCommand('indentLess'),
  F12: (cm) => codeNavGoToDefinitionFromEditor(cm),
};

function createEditor() {
  editor = CodeMirror(dom.editor, {
    value: '',
    mode: MARKDOWN_MODE,
    theme: 'mdtool',
    lineWrapping: true,
    lineNumbers: false,
    indentUnit: 2,
    tabSize: 4,
    indentWithTabs: false,
    smartIndent: true,
    autoCloseBrackets: MARKDOWN_AUTO_CLOSE,
    matchBrackets: true,
    styleActiveLine: { nonEmpty: true },
    scrollbarStyle: 'native',
    // Give input priority: highlight in short background slices and wait a
    // little after the last edit before doing viewport-wide work.
    workTime: 30,
    workDelay: 200,
    extraKeys: MARKDOWN_EXTRA_KEYS,
  });

  editor.on('mousedown', (cm, event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    if (!codeNavLanguageForCurrent()) return;
    const pos = cm.coordsChar(
      { left: event.clientX, top: event.clientY },
      'window'
    );
    const word = codeNavWordAtText(
      cm.getValue(),
      cm.indexFromPos(pos)
    );
    if (!word) return;
    event.preventDefault();
    codeNavGoToDefinitionFromWord(word, {
      caret: { line: pos.line, ch: pos.ch },
    });
  });

  editor.on('change', (cm, change) => {
    state.rev++;
    const structural = !change || change.origin !== 'setValue';
    if (structural) {
      lastEditorInputAt = performance.now();
      if (!state.dirty) {
        state.dirty = true;
        updateDirtyUI();
      }
    }
    scheduleDirtyCheck();
    scheduleStatsUpdate();
    if (state.kind === 'markdown' && state.mode !== 'edit') {
      cancelPreviewFinalize();
      // Text must appear immediately. Single-line edits patch just the
      // affected preview block; structural edits use the fast live render.
      if (tryPatchPreviewBlock(change)) {
        pendingPreviewFinalize = { full: true };
        schedulePreviewFinalize();
      } else {
        const result = renderPreview(false, { live: true });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      }
    } else {
      scheduleRender(false);
    }
    if (state.editorSearch && state.editorSearch.open) scheduleEditorSearchRefresh();
    if (state.kind === 'markdown') {
      scheduleMarkdownDiagnostics();
      if (state.mode === 'edit') {
        scheduleWorkspaceTocFromEditor();
      }
      if (!editorCompletion.applying) {
        if (change && change.origin === 'setValue') hideEditorCompletion();
        else scheduleEditorCompletionUpdate();
      }
    }
    if (state.codePanelOpen && codeNavSupported()) {
      scheduleCodeNavRefresh(false);
    }
  });
  editor.on('cursorActivity', () => {
    updateCursor();
    if (
      state.kind === 'markdown' &&
      !editorCompletion.applying &&
      editorCompletion.box &&
      !editorCompletion.box.hidden
    ) {
      scheduleEditorCompletionUpdate(false, 0);
    }
    if (
      state.mode === 'split' &&
      state.kind === 'markdown' &&
      editor.hasFocus()
    ) {
      scheduleSyncFromCursor();
    }
  });
  editor.on('scroll', () => {
    syncFromEditor();
    hideEditorCompletion();
  });
  editor.on('blur', () => window.setTimeout(hideEditorCompletion, 0));
  window.addEventListener('resize', hideEditorCompletion);
  editor.setCursor({ line: 0, ch: 0 });
}

/* ------------------------------------------------------------------ *
 * Second file editor under an HTML page
 * ------------------------------------------------------------------ */
let companionSaveTimer = null;

function ensureCompanionEditor() {
  if (companionEditor || !dom.companionEditor) return companionEditor;
  companionEditor = CodeMirror(dom.companionEditor, {
    value: '',
    mode: null,
    theme: 'mdtool',
    lineWrapping: true,
    lineNumbers: true,
    indentUnit: 2,
    tabSize: 2,
    indentWithTabs: false,
    smartIndent: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    styleActiveLine: { nonEmpty: true },
    scrollbarStyle: 'native',
  });
  companionEditor.on('change', () => {
    const companion = state.companion;
    if (!companion) return;
    companion.text = companionEditor.getValue();
    updateCompanionDirty();
    scheduleCompanionSave();
    scheduleRender(false);
  });
  companionEditor.on('focus', () => native.send('companion-focus', { focused: true }));
  companionEditor.on('blur', () => native.send('companion-focus', { focused: false }));
  return companionEditor;
}

function companionText() {
  if (companionEditor) return companionEditor.getValue();
  return state.companion ? state.companion.text : '';
}

function updateCompanionDirty() {
  const companion = state.companion;
  if (!companion) return;
  companion.dirty = companionText() !== companion.savedText;
  if (dom.companionDirty) dom.companionDirty.hidden = !companion.dirty;
}

function updateCompanionUI() {
  const companion = state.companion;
  const available = state.hasDoc && state.kind === 'html';
  if (dom.companionBtn) {
    dom.companionBtn.hidden = !available;
    const active = !!(available && companion && companion.visible);
    dom.companionBtn.classList.toggle('is-active', active);
    dom.companionBtn.setAttribute('aria-pressed', String(active));
    dom.companionBtn.title = companion
      ? active
        ? 'Hide the second file'
        : 'Show the second file'
      : 'Open a second file (CSS or JS) below this page';
  }
  if (!dom.companionPane) return;
  const show = !!(available && companion && companion.visible);
  dom.companionPane.hidden = !show;
  window.requestAnimationFrame(() => {
    if (editor) editor.refresh();
    if (show && companionEditor) companionEditor.refresh();
  });
  if (!show) return;
  if (dom.companionTitle) {
    dom.companionTitle.textContent = companion.name || 'Second file';
    dom.companionTitle.title =
      (companion.path || '') +
      (companion.kind === 'js' ? ' — scripts stay disabled in the preview' : '');
  }
  if (dom.companionDirty) dom.companionDirty.hidden = !companion.dirty;
  if (dom.companionNote) {
    const isJs = companion.kind === 'js';
    dom.companionNote.hidden = !isJs;
    dom.companionNote.textContent = isJs
      ? state.runScripts
        ? 'scripts on'
        : 'preview scripts off'
      : '';
    dom.companionNote.classList.toggle('is-on', isJs && state.runScripts);
  }
}

function loadCompanion(payload) {
  if (!payload) {
    clearCompanionLocal();
    return;
  }
  const content = String(payload.content == null ? '' : payload.content);
  state.companion = {
    path: String(payload.path || ''),
    name: payload.name || 'Second file',
    kind: ['css', 'js', 'html', 'text'].includes(payload.kind) ? payload.kind : 'text',
    language: payload.language || 'text',
    encoding: payload.encoding || 'utf-8',
    text: content,
    savedText: content,
    dirty: false,
    visible: true,
    saveRequest: 0,
    savePending: null,
  };
  ensureCompanionEditor();
  if (companionEditor) {
    companionEditor.setOption('mode', state.companion.kind === 'html' ? HTML_MODE : null);
    companionEditor.setValue(content);
    companionEditor.clearHistory();
    companionEditor.setCursor({ line: 0, ch: 0 });
  }
  updateCompanionUI();
  if (state.kind === 'html' && state.mode !== 'preview') scheduleRender(true);
}

function clearCompanionLocal() {
  const hadCompanion = !!state.companion;
  if (companionFocused()) native.send('companion-focus', { focused: false });
  state.companion = null;
  if (companionSaveTimer) {
    clearTimeout(companionSaveTimer);
    companionSaveTimer = null;
  }
  updateCompanionUI();
  if (hadCompanion && state.kind === 'html' && state.mode !== 'preview') {
    scheduleRender(true);
  }
}

function saveCompanion(manual) {
  const companion = state.companion;
  if (!companion || !companion.path) return;
  const request = ++companion.saveRequest;
  const text = companionText();
  companion.savePending = { request, text };
  native.send('companion-save', { request, text, manual: manual === true });
}

function scheduleCompanionSave() {
  if (companionSaveTimer) {
    clearTimeout(companionSaveTimer);
    companionSaveTimer = null;
  }
  if (!autosaveEnabled()) return;
  companionSaveTimer = setTimeout(() => {
    companionSaveTimer = null;
    if (state.companion && state.companion.dirty) saveCompanion(false);
  }, 900);
}

function applyCompanionSaved(payload) {
  const data = payload || {};
  const companion = state.companion;
  if (!companion) return;
  if (!data.ok) {
    showToast(data.error || 'Could not save the second file', 'error');
    return;
  }
  if (
    companion.savePending &&
    Number(data.request) === companion.savePending.request
  ) {
    companion.savedText = companion.savePending.text;
    companion.savePending = null;
  }
  updateCompanionDirty();
}

function closeCompanion() {
  const companion = state.companion;
  if (!companion) return;
  // Queue a save before the close so edits are not lost; native handles the
  // bridge messages in order.
  if (companion.dirty) saveCompanion(true);
  native.send('companion-close');
}

function companionFocused() {
  const active = document.activeElement;
  return !!(active && dom.companionPane && dom.companionPane.contains(active));
}

function toggleCompanion() {
  if (!state.hasDoc || state.kind !== 'html') return;
  const companion = state.companion;
  if (!companion) {
    if (state.mode === 'preview') applyMode('split', { persist: false });
    native.send('companion-open-request');
    return;
  }
  if (state.mode === 'preview') applyMode('split', { persist: false });
  companion.visible = !companion.visible;
  updateCompanionUI();
  scheduleRender(true);
  if (companion.visible) {
    window.requestAnimationFrame(() => {
      if (companionEditor) {
        companionEditor.refresh();
        companionEditor.focus();
      }
    });
  } else if (editor) {
    editor.focus();
  }
}

let runScriptsWarningShown = false;

function updateRunScriptsUI() {
  if (!dom.runScriptsBtn) return;
  const available = state.hasDoc && state.kind === 'html';
  dom.runScriptsBtn.hidden = !available;
  dom.runScriptsBtn.classList.toggle('is-active', available && !!state.runScripts);
  dom.runScriptsBtn.setAttribute('aria-pressed', String(available && !!state.runScripts));
  dom.runScriptsBtn.title = state.runScripts
    ? 'Scripts run in the preview (sandboxed) — click to disable'
    : 'Run scripts in the HTML preview (sandboxed)';
}

function toggleRunScripts() {
  if (!state.hasDoc || state.kind !== 'html') return;
  state.runScripts = !state.runScripts;
  updateRunScriptsUI();
  updateCompanionUI();
  if (state.runScripts) {
    showToast(
      runScriptsWarningShown
        ? 'Preview scripts enabled'
        : 'Preview scripts enabled — only use this with trusted pages',
      '',
      3400
    );
    runScriptsWarningShown = true;
  }
  scheduleRender(true);
}

function setupCompanion() {
  if (dom.runScriptsBtn) {
    dom.runScriptsBtn.addEventListener('click', toggleRunScripts);
  }
  if (dom.companionBtn) {
    dom.companionBtn.addEventListener('click', toggleCompanion);
  }
  if (dom.companionOpen) {
    dom.companionOpen.addEventListener('click', () => {
      if (state.mode === 'preview') applyMode('split', { persist: false });
      native.send('companion-open-request');
    });
  }
  if (dom.companionSave) {
    dom.companionSave.addEventListener('click', () => saveCompanion(true));
  }
  if (dom.companionClose) {
    dom.companionClose.addEventListener('click', closeCompanion);
  }
  ensureCompanionEditor();
  updateRunScriptsUI();
  updateCompanionUI();
}

function companionPreviewCss() {
  const companion = state.companion;
  if (!companion || !companion.visible || companion.kind !== 'css') return '';
  const css = companionText();
  if (!css.trim()) return '';
  // A literal </style> inside the CSS would close the injected element.
  return css.replace(/<\/style/gi, '<\\/style');
}

function companionPreviewJs() {
  const companion = state.companion;
  if (!state.runScripts || !companion || !companion.visible || companion.kind !== 'js') {
    return '';
  }
  const js = companionText();
  if (!js.trim()) return '';
  return js.replace(/<\/script/gi, '<\\/script');
}

function scriptMatchesCompanion(src) {
  const companion = state.companion;
  if (!companion || !companion.path) return false;
  let clean = String(src || '').split(/[?#]/)[0];
  try { clean = decodeURIComponent(clean); } catch (e) {}
  const name = clean.split(/[\\/]/).pop().toLowerCase();
  const companionName = companion.path.split(/[\\/]/).pop().toLowerCase();
  return !!name && name === companionName;
}

// When scripts are enabled the preview keeps an opaque origin, so it cannot
// reach the parent document. Also disable the native bridge object inside the
// frame as a second line of defence (the main frame bridge remains available).
function previewBridgeGuard() {
  return (
    '<script data-esp-guard>(function(){' +
      'try{delete window.webkit;}catch(e){}' +
      'try{delete window.chrome.webview;}catch(e){}' +
      'try{var b=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.bridge;' +
      'if(b){var n=function(){};' +
      'try{Object.defineProperty(b,"postMessage",{value:n,writable:false,configurable:false});}' +
      'catch(e){b.postMessage=n;}}}catch(e){}' +
      'try{var cv=window.chrome&&window.chrome.webview;' +
      'if(cv){var n2=function(){};' +
      'try{Object.defineProperty(cv,"postMessage",{value:n2,writable:false,configurable:false});}' +
      'catch(e){cv.postMessage=n2;}}}catch(e){}' +
    '})();</' + 'script>'
  );
}

function injectPreviewExtras(html) {
  let output = html;
  if (state.runScripts) {
    const guard = previewBridgeGuard();
    if (/<head[^>]*>/i.test(output)) {
      output = output.replace(/<head([^>]*)>/i, '<head$1>' + guard);
    } else {
      output = guard + output;
    }
  }
  const css = companionPreviewCss();
  if (css) {
    const tag = '<style data-esp-companion>\n' + css + '\n</style>';
    if (/<\/head>/i.test(output)) output = output.replace(/<\/head>/i, tag + '</head>');
    else output += tag;
  }
  if (state.runScripts) {
    const js = companionPreviewJs();
    if (js) {
      let inserted = false;
      output = output.replace(
        /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
        (match, attrs) => {
          if (inserted) return match;
          const src = attrs.match(/\bsrc\s*=\s*(["'])([^"']*)\1/i);
          if (!src || !scriptMatchesCompanion(src[2])) return match;
          inserted = true;
          const kept = attrs.replace(/\s*\bsrc\s*=\s*(["'])[^"']*\1/i, '').trim();
          return (
            '<script data-esp-companion' +
            (kept ? ' ' + kept : '') +
            '>\n' +
            js +
            '\n</script>'
          );
        }
      );
      if (!inserted) {
        const tag = '<script data-esp-companion>\n' + js + '\n</script>';
        if (/<\/body>/i.test(output)) output = output.replace(/<\/body>/i, tag + '</body>');
        else output += tag;
      }
    }
  }
  return output;
}

/* ------------------------------------------------------------------ *
 * Split view / scrolling
 * ------------------------------------------------------------------ */
let ignorePreviewScrollUntil = 0;
let ignoreEditorScrollUntil = 0;
let previewAnchorsCache = null;
let cursorSyncFrame = null;
let cursorSyncTimer = null;
let lastEditorInputAt = 0;

function invalidatePreviewSourceAnchors() {
  previewAnchorsCache = null;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function markdownPreviewAnchors() {
  if (previewAnchorsCache) return previewAnchorsCache;
  const anchors = [];
  if (!dom.preview) {
    previewAnchorsCache = anchors;
    return anchors;
  }
  const nodes = dom.preview.querySelectorAll('[data-source-line]');
  let order = 0;
  for (const el of nodes) {
    if (el.closest('.syntax-issues')) continue;
    const start = Number(el.getAttribute('data-source-line'));
    if (!Number.isFinite(start)) continue;
    const endRaw = Number(el.getAttribute('data-source-end-line'));
    const end = Number.isFinite(endRaw) && endRaw >= start ? endRaw : start;
    let depth = 0;
    for (let parent = el.parentElement; parent && parent !== dom.preview; parent = parent.parentElement) {
      depth++;
    }
    anchors.push({ el, start, end, depth, order: order++ });
  }
  anchors.sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  previewAnchorsCache = anchors;
  return anchors;
}

function markdownAnchorMetrics(anchor) {
  if (!anchor || !anchor.el || !anchor.el.isConnected) return null;
  const pane = dom.previewPane;
  const paneRect = pane.getBoundingClientRect();
  const rect = anchor.el.getBoundingClientRect();
  if (!rect || (rect.width <= 0 && rect.height <= 0)) return null;
  const height = Math.max(1, rect.height);
  const top = rect.top - paneRect.top + pane.scrollTop;
  return { top, height, bottom: top + height };
}

function preferInnerAnchor(candidate, current) {
  if (!current) return true;
  const candidateSpan = candidate.anchor.end - candidate.anchor.start;
  const currentSpan = current.anchor.end - current.anchor.start;
  if (candidateSpan !== currentSpan) return candidateSpan < currentSpan;
  if (candidate.anchor.depth !== current.anchor.depth) {
    return candidate.anchor.depth > current.anchor.depth;
  }
  return candidate.anchor.order > current.anchor.order;
}

function previewAnchorForLine(anchors, line) {
  let best = null;
  for (const anchor of anchors) {
    const metrics = markdownAnchorMetrics(anchor);
    if (!metrics) continue;
    const span = anchor.end - anchor.start;
    const contains = line >= anchor.start && line <= anchor.end;
    const distance = contains ? 0 : line < anchor.start ? anchor.start - line : line - anchor.end;
    const candidate = { anchor, metrics, span, contains, distance };
    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.distance !== best.distance) {
      if (candidate.distance < best.distance) best = candidate;
      continue;
    }
    if (candidate.contains && best.contains) {
      if (preferInnerAnchor(candidate, best)) best = candidate;
      continue;
    }
    if (!candidate.contains && !best.contains) {
      const candidateIsNext = anchor.start > line;
      const bestIsNext = best.anchor.start > line;
      if (candidateIsNext !== bestIsNext) {
        if (candidateIsNext) best = candidate;
        continue;
      }
      if (preferInnerAnchor(candidate, best)) best = candidate;
      continue;
    }
    if (candidate.contains) best = candidate;
  }
  return best;
}

function previewPointForSourceLine(line) {
  const anchors = markdownPreviewAnchors();
  if (!anchors.length) return null;
  const best = previewAnchorForLine(anchors, line);
  if (!best) return null;
  const spanLines = best.anchor.end - best.anchor.start + 1;
  const fraction =
    line < best.anchor.start
      ? 0
      : line > best.anchor.end
        ? 1
        : clampNumber((line - best.anchor.start) / spanLines, 0, 1);
  return {
    y: best.metrics.top + fraction * best.metrics.height,
    anchor: best.anchor,
    metrics: best.metrics,
  };
}

function previewContentTopOffset() {
  const paneStyle = getComputedStyle(dom.previewPane);
  const previewStyle = getComputedStyle(dom.preview);
  return (parseFloat(paneStyle.paddingTop) || 0) + (parseFloat(previewStyle.paddingTop) || 0);
}

function editorContentTopOffset() {
  if (!editor) return 0;
  return editor.charCoords({ line: 0, ch: 0 }, 'local').top;
}

function editorTopVisibleLine() {
  if (!editor) return 0;
  const rect = editor.getScrollerElement().getBoundingClientRect();
  const line = editor.lineAtHeight(rect.top + 2, 'window');
  return clampNumber(line, 0, Math.max(0, editor.lineCount() - 1));
}

function editorCursorVisible() {
  if (!editor) return false;
  const coords = editor.cursorCoords(null, 'window');
  const rect = editor.getScrollerElement().getBoundingClientRect();
  return coords.bottom > rect.top && coords.top < rect.bottom;
}

function editorCursorViewportFraction() {
  if (!editor) return 0;
  const coords = editor.cursorCoords(null, 'window');
  const rect = editor.getScrollerElement().getBoundingClientRect();
  const center = (coords.top + coords.bottom) / 2;
  return clampNumber((center - rect.top) / Math.max(1, rect.height), 0, 1);
}

function previewTopVisibleSourceLine(anchors) {
  const pane = dom.previewPane;
  const paneRect = pane.getBoundingClientRect();
  const scrollTop = pane.scrollTop;
  let crossing = null;
  let below = null;
  let above = null;
  for (const anchor of anchors) {
    const metrics = markdownAnchorMetrics(anchor);
    if (!metrics) continue;
    const top = metrics.top - scrollTop + paneRect.top;
    const bottom = top + metrics.height;
    if (bottom <= paneRect.top + 0.5) {
      const candidate = { anchor, metrics, top, bottom, fraction: 1 };
      if (!above || bottom > above.bottom) above = candidate;
      continue;
    }
    if (top >= paneRect.bottom - 0.5) continue;
    if (top <= paneRect.top + 1) {
      const candidate = {
        anchor,
        metrics,
        top,
        bottom,
        fraction: clampNumber((paneRect.top - top) / metrics.height, 0, 1),
      };
      if (!crossing || preferInnerAnchor(candidate, crossing)) crossing = candidate;
    } else {
      const candidate = { anchor, metrics, top, bottom, fraction: 0 };
      if (
        !below ||
        top < below.top - 1 ||
        (Math.abs(top - below.top) <= 1 && preferInnerAnchor(candidate, below))
      ) {
        below = candidate;
      }
    }
  }
  const chosen = crossing || below || above;
  if (!chosen) return null;
  const spanLines = chosen.anchor.end - chosen.anchor.start + 1;
  return clampNumber(
    chosen.anchor.start + Math.floor(chosen.fraction * spanLines),
    chosen.anchor.start,
    chosen.anchor.end
  );
}

function scrollPreviewToSourceLine(line, fraction, aroundCursor) {
  const point = previewPointForSourceLine(line);
  if (!point) return false;
  const pane = dom.previewPane;
  const topOffset = previewContentTopOffset();
  const desiredOffset = aroundCursor
    ? topOffset + fraction * Math.max(0, pane.clientHeight - topOffset)
    : topOffset;
  const max = Math.max(0, pane.scrollHeight - pane.clientHeight);
  const next = clampNumber(point.y - desiredOffset, 0, max);
  ignorePreviewScrollUntil = Date.now() + 120;
  pane.scrollTop = next;
  return true;
}

function scrollEditorToSourceLineAtTop(line) {
  if (!editor) return;
  const target = clampNumber(line, 0, Math.max(0, editor.lineCount() - 1));
  const info = editor.getScrollInfo();
  const topOffset = editorContentTopOffset();
  const lineY = editor.charCoords({ line: target, ch: 0 }, 'local').top;
  const max = Math.max(0, info.height - info.clientHeight);
  const next = clampNumber(lineY - topOffset, 0, max);
  ignoreEditorScrollUntil = Date.now() + 120;
  editor.scrollTo(null, next);
}

function syncPreviewByRatio(force) {
  if (!editor) return;
  const info = editor.getScrollInfo();
  const max = info.height - info.clientHeight;
  if (max <= 0) return;
  const ratio = info.top / max;
  const pMax = dom.previewPane.scrollHeight - dom.previewPane.clientHeight;
  if (pMax <= 0) return;
  ignorePreviewScrollUntil = Date.now() + 120;
  dom.previewPane.scrollTop = ratio * pMax;
}

function syncEditorByRatio() {
  if (!editor) return;
  if (Date.now() < ignorePreviewScrollUntil) return;
  const pMax = dom.previewPane.scrollHeight - dom.previewPane.clientHeight;
  if (pMax <= 0) return;
  const ratio = dom.previewPane.scrollTop / pMax;
  const info = editor.getScrollInfo();
  const max = info.height - info.clientHeight;
  if (max <= 0) return;
  ignoreEditorScrollUntil = Date.now() + 120;
  editor.scrollTo(null, ratio * max);
}

function syncFromEditor(force) {
  if (!editor || state.mode !== 'split') return;
  if (!force && Date.now() < ignoreEditorScrollUntil) return;
  if (state.kind === 'markdown') {
    const anchors = markdownPreviewAnchors();
    if (anchors.length) {
      const cursorActive = editor.hasFocus() && editorCursorVisible();
      const line = cursorActive
        ? editor.getCursor('head').line
        : editorTopVisibleLine();
      const fraction = cursorActive ? editorCursorViewportFraction() : 0;
      if (scrollPreviewToSourceLine(line, fraction, cursorActive)) return;
    }
  }
  syncPreviewByRatio(force);
}

function syncFromPreview() {
  if (!editor || state.mode !== 'split') return;
  if (Date.now() < ignorePreviewScrollUntil) return;
  if (state.kind === 'markdown') {
    const anchors = markdownPreviewAnchors();
    if (anchors.length) {
      const line = previewTopVisibleSourceLine(anchors);
      if (line != null) {
        scrollEditorToSourceLineAtTop(line);
        return;
      }
    }
  }
  syncEditorByRatio();
}

function scheduleSyncFromCursor() {
  // While keys are arriving, do not pay for preview layout/scroll work on
  // every keystroke. Coalesce it until the user pauses briefly.
  if (performance.now() - lastEditorInputAt < 140) {
    if (cursorSyncFrame != null) {
      cancelAnimationFrame(cursorSyncFrame);
      cursorSyncFrame = null;
    }
    clearTimeout(cursorSyncTimer);
    cursorSyncTimer = window.setTimeout(() => {
      cursorSyncTimer = null;
      scheduleSyncFromCursor();
    }, 160);
    return;
  }
  if (cursorSyncFrame != null) return;
  cursorSyncFrame = window.requestAnimationFrame(() => {
    cursorSyncFrame = null;
    if (
      !editor ||
      state.mode !== 'split' ||
      state.kind !== 'markdown' ||
      !editor.hasFocus()
    ) {
      return;
    }
    syncFromEditor();
  });
}

function setSplit(pct, persist) {
  const clamped = Math.min(78, Math.max(22, pct));
  state.split = Math.round(clamped * 10) / 10;
  dom.split.style.setProperty('--split', state.split + '%');
  if (persist) {
    store(STORE.split, state.split);
    if (editor) editor.refresh();
  }
  if (state.kind === 'todo') resizeTodoTextareas();
}

function setupDivider() {
  let dragging = false;
  let raf = null;

  const move = (clientX) => {
    const rect = dom.split.getBoundingClientRect();
    if (rect.width <= 0) return;
    setSplit(((clientX - rect.left) / rect.width) * 100, false);
    if (!raf) {
      raf = window.requestAnimationFrame(() => {
        raf = null;
        if (editor) editor.refresh();
      });
    }
  };

  dom.divider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    dragging = true;
    dom.divider.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing');
    event.preventDefault();
  });
  dom.divider.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    move(event.clientX);
  });
  const stop = (event) => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('resizing');
    try { dom.divider.releasePointerCapture(event.pointerId); } catch (e) {}
    store(STORE.split, state.split);
    if (editor) editor.refresh();
  };
  dom.divider.addEventListener('pointerup', stop);
  dom.divider.addEventListener('pointercancel', stop);
  dom.divider.addEventListener('dblclick', () => setSplit(50, true));
  dom.divider.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { setSplit(state.split - 2, true); event.preventDefault(); }
    else if (event.key === 'ArrowRight') { setSplit(state.split + 2, true); event.preventDefault(); }
    else if (event.key === 'Home') { setSplit(30, true); event.preventDefault(); }
    else if (event.key === 'End') { setSplit(70, true); event.preventDefault(); }
  });
}

/* ------------------------------------------------------------------ *
 * Mode / theme
 * ------------------------------------------------------------------ */
function applyMode(mode, opts) {
  closeTodoDatePicker(false);
  const options = opts || {};
  if (!['edit', 'split', 'preview'].includes(mode)) mode = 'split';
  if (!state.image) {
    if (isCodeViewKind(state.kind)) mode = 'edit';
    else if (state.kind === 'binary' || isReaderKind(state.kind)) mode = 'preview';
  }
  if (mode === 'edit' && state.previewSearch && state.previewSearch.open) {
    closePreviewSearch();
  }
  if (mode === 'preview' && state.editorSearch && state.editorSearch.open) {
    closeEditorSearch();
  }
  state.mode = mode;
  document.body.classList.remove('mode-edit', 'mode-split', 'mode-preview');
  document.body.classList.add('mode-' + mode);
  syncCsvFilterButton();

  if (options.persist !== false) store(STORE.mode, mode);

  window.requestAnimationFrame(() => {
    if (editor && !isCodeViewKind(state.kind)) editor.refresh();
    if (state.image && state.kind === 'binary') {
      if (mode === 'preview') {
        if (state.binaryObserver) {
          state.binaryObserver.disconnect();
          state.binaryObserver = null;
        }
        if (state.binaryTimer) {
          clearTimeout(state.binaryTimer);
          state.binaryTimer = null;
        }
        state.binaryDom = null;
      } else if (state.binary && !state.binaryDom) {
        renderBinaryPreview();
      }
    }
    if (options.focus) {
      if (state.image) {
        if (mode !== 'edit') dom.previewPane.focus();
        else if (state.kind === 'binary' && state.binaryDom && state.binaryDom.scroll) {
          state.binaryDom.scroll.focus({ preventScroll: true });
        } else if (isCodeViewKind(state.kind) && dom.codeInput) {
          dom.codeInput.focus();
        }
      } else if (isCodeViewKind(state.kind) && dom.codeInput) dom.codeInput.focus();
      else if (mode === 'preview') dom.previewPane.focus();
      else if (editor) editor.focus();
    }
    if (mode === 'split' && state.kind === 'markdown') syncFromEditor(true);
  });

  if (state.hasDoc) {
    if (mode !== 'edit') scheduleRender(true);
    updateStats();
  }
  if (options.notify !== false) sendUiState();
}

function applyTheme(theme, opts) {
  const options = opts || {};
  if (theme !== 'light' && theme !== 'dark') theme = 'light';
  state.theme = theme;
  document.documentElement.dataset.theme = theme;

  // Mermaid diagrams bake in their colours, so re-render them.
  if (state.hasDoc && state.mode !== 'edit') scheduleRender(true);

  if (options.notify !== false) sendUiState();
}

function toggleTheme() {
  setThemeMode(state.theme === 'dark' ? 'light' : 'dark');
}

function sendUiState() {
  native.send('ui-state', {
    mode: state.mode,
    theme: state.theme,
    hasDoc: state.hasDoc,
  });
}

function setZoom(level) {
  const clamped = Math.min(3, Math.max(0.6, Math.round(level * 10) / 10));
  state.zoom = clamped;
  store(STORE.zoom, clamped);
  native.send('zoom', { level: clamped });
  showToast('Zoom ' + Math.round(clamped * 100) + '%', '', 1100);
}

/* ------------------------------------------------------------------ *
 * Links, images, overlays
 * ------------------------------------------------------------------ */
function resolveUrl(href) {
  try {
    return new URL(href, state.baseHref || state.cwdHref || document.baseURI);
  } catch (e) {
    return null;
  }
}

function handlePreviewClick(event) {
  if (event.target.closest('.todo-view')) {
    if (handleTodoPreviewClick(event)) return;
  }

  const anchor = event.target.closest('a');
  if (anchor) {
    const href = anchor.getAttribute('href') || anchor.getAttribute('xlink:href') || '';
    if (!href || href.startsWith('#')) return;
    event.preventDefault();
    const url = resolveUrl(href);
    if (!url) return;
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      native.send('open-external', { uri: url.href });
      return;
    }
    if (url.protocol === 'file:') {
      const path = decodeURIComponent(url.pathname);
      if (/\.(md|markdown|mdown|mkd|mdx|txt|csv|tsv|tab|todo|todotxt|dot|gv)$/i.test(path)) {
        native.send('open-path', {
          uri: url.href,
          preview: state.workspace ? true : false,
          text: currentText(),
        });
      } else {
        native.send('open-external', { uri: url.href });
      }
    }
    return;
  }

  const clearFilters = event.target.closest('#preview .csv-filter-clear');
  if (clearFilters) {
    event.preventDefault();
    clearCsvFilters();
    scheduleRender(true);
    return;
  }

  const sortButton = event.target.closest('#preview .csv-sort');
  if (sortButton) {
    event.preventDefault();
    handleCsvColumnClick(Number(sortButton.getAttribute('data-column')), event);
    return;
  }

  const taskCheckbox = event.target.closest('#preview input[type="checkbox"][data-task-index]');
  if (taskCheckbox) {
    togglePreviewTask(taskCheckbox);
    return;
  }

  const diagram = event.target.closest('#preview .mermaid');
  if (diagram) {
    const svg = diagram.querySelector('svg');
    if (svg) {
      event.preventDefault();
      openViewer(svg);
    }
    return;
  }

  const img = event.target.closest('#preview img');
  if (img) {
    event.preventDefault();
    openViewer(img);
  }
}

/* ------------------------------------------------------------------ *
 * Image / diagram viewer
 * ------------------------------------------------------------------ */
const viewer = {
  scale: 1,
  x: 0,
  y: 0,
  baseW: 1,
  baseH: 1,
  isSvg: false,
  dragging: false,
  pointerId: null,
  startPointerX: 0,
  startPointerY: 0,
  startX: 0,
  startY: 0,
  moved: false,
  returnFocus: null,
};

function applyViewer() {
  dom.viewerContent.style.transform =
    'translate(' + viewer.x + 'px, ' + viewer.y + 'px) scale(' + viewer.scale + ')';
  dom.viewerZoomLabel.textContent = Math.round(viewer.scale * 100) + '%';
}

function fitViewer() {
  if (dom.lightbox.hidden) return;
  const stage = dom.viewerStage;
  const padding = 28;
  const availW = Math.max(40, stage.clientWidth - padding * 2);
  const availH = Math.max(40, stage.clientHeight - padding * 2);
  const fit = Math.min(availW / viewer.baseW, availH / viewer.baseH);
  const cap = viewer.isSvg ? 3 : 2;
  let scale = Math.min(fit, cap);
  if (!isFinite(scale) || scale <= 0) scale = 1;
  viewer.scale = Math.max(0.05, Math.min(8, scale));
  viewer.x = (stage.clientWidth - viewer.baseW * viewer.scale) / 2;
  viewer.y = (stage.clientHeight - viewer.baseH * viewer.scale) / 2;
  applyViewer();
}

function zoomViewer(factor, px, py) {
  const stage = dom.viewerStage;
  const cx = px == null ? stage.clientWidth / 2 : px;
  const cy = py == null ? stage.clientHeight / 2 : py;
  const next = Math.max(0.05, Math.min(8, viewer.scale * factor));
  const lx = (cx - viewer.x) / viewer.scale;
  const ly = (cy - viewer.y) / viewer.scale;
  viewer.scale = next;
  viewer.x = cx - lx * next;
  viewer.y = cy - ly * next;
  applyViewer();
}

function setViewerScale(scale) {
  const stage = dom.viewerStage;
  const cx = stage.clientWidth / 2;
  const cy = stage.clientHeight / 2;
  const lx = (cx - viewer.x) / viewer.scale;
  const ly = (cy - viewer.y) / viewer.scale;
  viewer.scale = Math.max(0.05, Math.min(8, scale));
  viewer.x = cx - lx * viewer.scale;
  viewer.y = cy - ly * viewer.scale;
  applyViewer();
}

function panViewerBy(dx, dy) {
  viewer.x += dx;
  viewer.y += dy;
  applyViewer();
}

function openViewer(media) {
  if (!media || !dom.lightbox) return;
  const isSvg = media.tagName.toLowerCase() === 'svg';
  let baseW = 0;
  let baseH = 0;
  let content;

  if (isSvg) {
    const box = media.viewBox && media.viewBox.baseVal;
    const rect = media.getBoundingClientRect();
    baseW = (box && box.width) || rect.width || 800;
    baseH = (box && box.height) || rect.height || 600;
    const clone = media.cloneNode(true);
    clone.removeAttribute('style');
    clone.removeAttribute('width');
    clone.removeAttribute('height');
    clone.style.width = '100%';
    clone.style.height = '100%';
    clone.style.maxWidth = 'none';
    clone.style.display = 'block';
    content = clone;
  } else {
    baseW = media.naturalWidth || media.clientWidth || 800;
    baseH = media.naturalHeight || media.clientHeight || 600;
    const image = document.createElement('img');
    image.src = media.currentSrc || media.src;
    image.alt = media.alt || '';
    image.draggable = false;
    image.decoding = 'async';
    content = image;
  }

  if (!baseW || !baseH || !isFinite(baseW) || !isFinite(baseH)) {
    baseW = 800;
    baseH = 600;
  }

  viewer.baseW = baseW;
  viewer.baseH = baseH;
  viewer.isSvg = isSvg;
  viewer.scale = 1;
  viewer.x = 0;
  viewer.y = 0;
  viewer.returnFocus = document.activeElement;
  viewer.moved = false;
  endViewerDrag(null);

  dom.viewerContent.style.width = baseW + 'px';
  dom.viewerContent.style.height = baseH + 'px';
  dom.viewerContent.replaceChildren(content);
  dom.lightbox.hidden = false;
  fitViewer();
  dom.viewerStage.focus({ preventScroll: true });
}

function beginViewerDrag(event) {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  viewer.dragging = true;
  viewer.pointerId = event.pointerId;
  viewer.startPointerX = event.clientX;
  viewer.startPointerY = event.clientY;
  viewer.startX = viewer.x;
  viewer.startY = viewer.y;
  viewer.moved = false;
  try { dom.viewerContent.setPointerCapture(event.pointerId); } catch (e) {}
  dom.viewerContent.classList.add('dragging');
  event.preventDefault();
}

function moveViewerDrag(event) {
  if (!viewer.dragging || event.pointerId !== viewer.pointerId) return;
  const dx = event.clientX - viewer.startPointerX;
  const dy = event.clientY - viewer.startPointerY;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) viewer.moved = true;
  viewer.x = viewer.startX + dx;
  viewer.y = viewer.startY + dy;
  applyViewer();
}

function endViewerDrag(event) {
  if (!viewer.dragging) {
    dom.viewerContent.classList.remove('dragging');
    return;
  }
  const pointerId = viewer.pointerId;
  viewer.dragging = false;
  viewer.pointerId = null;
  dom.viewerContent.classList.remove('dragging');
  if (event && event.pointerId === pointerId) {
    try { dom.viewerContent.releasePointerCapture(pointerId); } catch (e) {}
  }
}

function setupViewer() {
  dom.viewerZoomIn.addEventListener('click', () => zoomViewer(1.25));
  dom.viewerZoomOut.addEventListener('click', () => zoomViewer(0.8));
  dom.viewerZoomLabel.addEventListener('click', () => setViewerScale(1));
  dom.viewerFit.addEventListener('click', fitViewer);
  dom.viewerClose.addEventListener('click', closeOverlays);

  dom.viewerContent.addEventListener('pointerdown', beginViewerDrag);
  dom.viewerContent.addEventListener('pointermove', moveViewerDrag);
  dom.viewerContent.addEventListener('pointerup', endViewerDrag);
  dom.viewerContent.addEventListener('pointercancel', endViewerDrag);
  dom.viewerContent.addEventListener('lostpointercapture', endViewerDrag);
  dom.viewerContent.addEventListener('dblclick', (event) => {
    event.preventDefault();
    fitViewer();
  });

  dom.viewerStage.addEventListener('click', (event) => {
    if (event.target !== dom.viewerStage) return;
    if (viewer.moved) {
      viewer.moved = false;
      return;
    }
    closeOverlays();
  });

  dom.viewerStage.addEventListener('wheel', (event) => {
    if (dom.lightbox.hidden) return;
    event.preventDefault();
    const rect = dom.viewerStage.getBoundingClientRect();
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    const factor = Math.max(0.5, Math.min(2, Math.exp(-delta * 0.0022)));
    zoomViewer(factor, event.clientX - rect.left, event.clientY - rect.top);
  }, { passive: false });
}

function handleViewerKey(event) {
  const key = event.key;
  if (key === 'Escape') { event.preventDefault(); closeOverlays(); return; }
  if (key === '+' || key === '=' || key === 'Add') {
    event.preventDefault();
    zoomViewer(1.25);
    return;
  }
  if (key === '-' || key === '_' || key === 'Subtract') {
    event.preventDefault();
    zoomViewer(0.8);
    return;
  }
  if (key === '0') { event.preventDefault(); fitViewer(); return; }
  if (key === '1') { event.preventDefault(); setViewerScale(1); return; }
  if (key === 'ArrowLeft') { event.preventDefault(); panViewerBy(60, 0); return; }
  if (key === 'ArrowRight') { event.preventDefault(); panViewerBy(-60, 0); return; }
  if (key === 'ArrowUp') { event.preventDefault(); panViewerBy(0, 60); return; }
  if (key === 'ArrowDown') { event.preventDefault(); panViewerBy(0, -60); return; }
}

function togglePreviewTask(checkbox) {
  const index = Number(checkbox.getAttribute('data-task-index'));
  let task = state.taskMap[index];
  if (!task) return;

  let lineText = editor.getLine(task.line) || '';
  const validMarker = lineText.charAt(task.ch - 1) === '[' &&
                      lineText.charAt(task.ch + 1) === ']';
  if (normalizeTaskLine(lineText) !== task.rawFirst || !validMarker) {
    // The editor moved between rendering and clicking; remap safely.
    const taskSource = taskSourceForEditor(editor.getValue());
    state.taskMap = buildTaskMap(taskSource.source, taskSource.offset);
    task = state.taskMap[index];
    if (!task) {
      showToast('This task moved; try again.', '', 1800);
      return;
    }
    lineText = editor.getLine(task.line) || '';
  }

  const marker = lineText.charAt(task.ch);
  if (!/[ xX]/.test(marker)) {
    showToast('Could not update this task.', 'error', 1800);
    return;
  }
  const next = checkbox.checked ? 'x' : ' ';
  if (marker === next) return;
  state.taskFocus = index;
  editor.replaceRange(
    next,
    { line: task.line, ch: task.ch },
    { line: task.line, ch: task.ch + 1 }
  );
}

function handleCsvFilterInput(event) {
  const input = event.target.closest('.csv-filter');
  if (!input) return;
  const column = Number(input.getAttribute('data-column'));
  if (!Number.isInteger(column)) return;
  if (!state.csvFilters) state.csvFilters = {};
  if (input.value.trim() === '') delete state.csvFilters[column];
  else state.csvFilters[column] = input.value;
  scheduleRender(false);
}

function handleCsvFilterKeydown(event) {
  const input = event.target.closest('.csv-filter');
  if (!input || event.key !== 'Escape') return;
  if (input.value === '') return;
  event.preventDefault();
  event.stopPropagation();
  input.value = '';
  const column = Number(input.getAttribute('data-column'));
  if (Number.isInteger(column) && state.csvFilters) delete state.csvFilters[column];
  scheduleRender(true);
}

function handleCsvColumnClick(column, event) {
  if (event.ctrlKey || event.metaKey) {
    const index = state.csvColumns.indexOf(column);
    if (index === -1) {
      state.csvColumns.push(column);
      state.csvActiveColumn = column;
    } else {
      state.csvColumns.splice(index, 1);
      state.csvActiveColumn = state.csvColumns.length
        ? state.csvColumns[state.csvColumns.length - 1]
        : null;
    }
    scheduleRender(true);
    return;
  }

  state.csvActiveColumn = column;
  const single = state.csvColumns.length === 1 && state.csvColumns[0] === column;
  if (!single) {
    state.csvColumns = [column];
    state.csvSort = { column, direction: 1 };
  } else if (!state.csvSort || state.csvSort.column !== column) {
    state.csvSort = { column, direction: 1 };
  } else if (state.csvSort.direction === 1) {
    state.csvSort.direction = -1;
  } else {
    state.csvSort = null;
  }
  scheduleRender(true);
}

/* ------------------------------------------------------------------ *
 * CSV column charts
 * ------------------------------------------------------------------ */
const SVG_NS = 'http://www.w3.org/2000/svg';
const CSV_CHART_MAX_POINTS = 1000;

function svgEl(name, attrs) {
  const element = document.createElementNS(SVG_NS, name);
  Object.entries(attrs || {}).forEach(([key, value]) => {
    element.setAttribute(key, String(value));
  });
  return element;
}

function svgText(parent, x, y, text, className, anchor) {
  const element = svgEl('text', {
    x,
    y,
    class: className || 'chart-label',
    'text-anchor': anchor || 'start',
  });
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function chartTitle(svg, title, description) {
  // Do not add an SVG <title>: WebKit would show its own black tooltip on top
  // of the chart's interactive hover card.
  const descElement = svgEl('desc');
  descElement.textContent = description;
  svg.appendChild(descElement);
  svg.setAttribute('aria-label', title);
}

function chartNumber(value) {
  if (!isFinite(value)) return '';
  const rounded = Math.round(value * 100) / 100;
  return Math.abs(rounded) >= 1000
    ? rounded.toLocaleString('en-US', { maximumFractionDigits: 1 })
    : String(rounded);
}

function chartExact(value) {
  if (!isFinite(value)) return '';
  return Number.isInteger(value)
    ? value.toLocaleString('en-US')
    : String(value);
}

function attachChartHover(svg) {
  const spec = svg.__chartHover;
  if (!spec) return;
  const host = svg.parentElement;
  if (!host) return;

  const tooltip = document.createElement('div');
  tooltip.className = 'chart-tooltip';
  tooltip.hidden = true;
  host.appendChild(tooltip);

  const hit = svgEl('rect', {
    x: spec.plotLeft,
    y: spec.plotTop,
    width: Math.max(0, spec.plotRight - spec.plotLeft),
    height: Math.max(0, spec.plotBottom - spec.plotTop),
    class: 'chart-hit',
  });
  svg.appendChild(hit);

  const markers = [];
  let crosshair = null;
  if (spec.kind === 'x') {
    crosshair = svgEl('line', {
      x1: spec.plotLeft,
      y1: spec.plotTop,
      x2: spec.plotLeft,
      y2: spec.plotBottom,
      class: 'chart-crosshair',
    });
    crosshair.style.visibility = 'hidden';
    svg.appendChild(crosshair);
    (spec.markerColors || []).forEach((color) => {
      const marker = svgEl('circle', {
        cx: 0,
        cy: 0,
        r: 4.5,
        class: 'chart-hover-point',
      });
      if (color) marker.style.fill = color;
      marker.style.visibility = 'hidden';
      svg.appendChild(marker);
      markers.push(marker);
    });
    svg.style.cursor = 'crosshair';
  } else {
    svg.style.cursor = 'default';
  }

  const clear = () => {
    tooltip.hidden = true;
    if (crosshair) crosshair.style.visibility = 'hidden';
    markers.forEach((marker) => {
      marker.style.visibility = 'hidden';
    });
    if (spec.bars) spec.bars.forEach((bar) => bar.classList.remove('hover'));
  };

  const show = (event) => {
    const rect = svg.getBoundingClientRect();
    const view = svg.viewBox.baseVal;
    if (!rect.width || !rect.height || !view.width || !view.height) return;
    const point = {
      x: ((event.clientX - rect.left) / rect.width) * view.width,
      y: ((event.clientY - rect.top) / rect.height) * view.height,
    };

    let index = -1;
    if (spec.kind === 'x') {
      if (point.x < spec.plotLeft || point.x > spec.plotRight) {
        clear();
        return;
      }
      let best = Infinity;
      spec.xs.forEach((x, candidate) => {
        const distance = Math.abs(x - point.x);
        if (distance < best) {
          best = distance;
          index = candidate;
        }
      });
    } else if (spec.kind === 'bar') {
      index = spec.indexAt(point);
    }
    if (index < 0) {
      clear();
      return;
    }

    const data = spec.tooltip(index);
    tooltip.replaceChildren();
    const title = document.createElement('div');
    title.className = 'chart-tooltip-title';
    title.textContent = data.title;
    tooltip.appendChild(title);
    (data.rows || []).forEach((row) => {
      const line = document.createElement('div');
      line.className = 'chart-tooltip-row';
      if (row.color) {
        const swatch = document.createElement('span');
        swatch.className = 'chart-tooltip-swatch';
        swatch.style.backgroundColor = row.color;
        line.appendChild(swatch);
      }
      const label = document.createElement('span');
      label.className = 'chart-tooltip-label';
      label.textContent = row.label;
      line.appendChild(label);
      const value = document.createElement('span');
      value.className = 'chart-tooltip-value';
      value.textContent = row.value;
      line.appendChild(value);
      tooltip.appendChild(line);
    });
    tooltip.hidden = false;

    if (crosshair) {
      const x = spec.xs[index];
      crosshair.setAttribute('x1', x);
      crosshair.setAttribute('x2', x);
      crosshair.style.visibility = 'visible';
      const positions = spec.markersAt ? spec.markersAt(index) : [];
      markers.forEach((marker, markerIndex) => {
        const position = positions[markerIndex];
        if (!position) {
          marker.style.visibility = 'hidden';
          return;
        }
        marker.setAttribute('cx', position.x);
        marker.setAttribute('cy', position.y);
        marker.style.visibility = 'visible';
      });
    }
    if (spec.bars) {
      spec.bars.forEach((bar, barIndex) => {
        bar.classList.toggle('hover', barIndex === index);
      });
    }

    const hostRect = host.getBoundingClientRect();
    let left = event.clientX - hostRect.left + 14;
    let top = event.clientY - hostRect.top - tooltip.offsetHeight - 12;
    if (top < 4) top = event.clientY - hostRect.top + 18;
    const maxLeft = host.clientWidth - tooltip.offsetWidth - 6;
    left = Math.max(6, Math.min(left, maxLeft));
    tooltip.style.left = left + 'px';
    tooltip.style.top = top + 'px';
  };

  svg.addEventListener('pointermove', show);
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointerleave', clear);
  svg.addEventListener('pointercancel', clear);
}

function truncateChartLabel(value, max) {
  const text = String(value);
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function numericChartSvg(info) {
  const values = info.values.slice(0, CSV_CHART_MAX_POINTS);
  const W = 760;
  const H = 360;
  const L = 60;
  const R = 24;
  const T = 24;
  const B = 52;
  const plotW = W - L - R;
  const plotH = H - T - B;

  const numbers = values.map((item) => item.value);
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  let padding = (max - min) * 0.08;
  if (!padding) padding = Math.max(1, Math.abs(max) * 0.05 || 1);
  const yMin = min - padding;
  const yMax = max + padding;
  const xFor = (index) =>
    values.length === 1 ? L + plotW / 2 : L + (index / (values.length - 1)) * plotW;
  const yFor = (value) => T + ((yMax - value) / (yMax - yMin)) * plotH;

  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
  chartTitle(
    svg,
    info.label + ' line chart',
    'Line chart of ' + info.total + ' numeric values in file order.'
  );

  for (let tick = 0; tick <= 4; tick++) {
    const value = yMin + ((yMax - yMin) * tick) / 4;
    const y = yFor(value);
    svg.appendChild(
      svgEl('line', { x1: L, y1: y, x2: W - R, y2: y, class: 'chart-grid' })
    );
    svgText(svg, L - 8, y + 3, chartNumber(value), 'chart-label', 'end');
  }
  svg.appendChild(svgEl('line', { x1: L, y1: T, x2: L, y2: T + plotH, class: 'chart-axis' }));
  svg.appendChild(
    svgEl('line', {
      x1: L,
      y1: T + plotH,
      x2: W - R,
      y2: T + plotH,
      class: 'chart-axis',
    })
  );

  const points = values.map((item, index) => ({
    x: xFor(index),
    y: yFor(item.value),
    item,
  }));
  if (points.length) {
    const linePath =
      'M' +
      points
        .map((point) => point.x.toFixed(1) + ',' + point.y.toFixed(1))
        .join(' L');
    const areaPath =
      'M' +
      points[0].x.toFixed(1) +
      ',' +
      (T + plotH).toFixed(1) +
      ' L' +
      points
        .map((point) => point.x.toFixed(1) + ',' + point.y.toFixed(1))
        .join(' L') +
      ' L' +
      points[points.length - 1].x.toFixed(1) +
      ',' +
      (T + plotH).toFixed(1) +
      ' Z';
    svg.appendChild(svgEl('path', { d: areaPath, class: 'chart-area' }));
    svg.appendChild(svgEl('path', { d: linePath, class: 'chart-line' }));
    if (points.length <= 200) {
      points.forEach((point) => {
        const circle = svgEl('circle', {
          cx: point.x,
          cy: point.y,
          r: 2.6,
          class: 'chart-point',
        });
        const title = svgEl('title');
        title.textContent =
          'Row ' +
          (point.item.sourceIndex + 1) +
          ': ' +
          chartNumber(point.item.value);
        circle.appendChild(title);
        svg.appendChild(circle);
      });
    }
  }

  const labelIndices = new Set([0, values.length - 1]);
  const step = Math.max(1, Math.ceil(values.length / 6));
  for (let index = step; index < values.length - 1; index += step) {
    labelIndices.add(index);
  }
  Array.from(labelIndices)
    .sort((a, b) => a - b)
    .forEach((index) => {
      svgText(
        svg,
        xFor(index),
        H - B + 22,
        String(values[index].sourceIndex + 1),
        'chart-label',
        'middle'
      );
    });

  if (points.length) {
    svg.__chartHover = {
      kind: 'x',
      plotLeft: L,
      plotRight: W - R,
      plotTop: T,
      plotBottom: T + plotH,
      xs: points.map((point) => point.x),
      markerColors: [null],
      markersAt(index) {
        return [{ x: points[index].x, y: points[index].y }];
      },
      tooltip(index) {
        const item = points[index].item;
        return {
          title: 'Row ' + (item.sourceIndex + 1),
          rows: [{ label: info.label, value: chartExact(item.value) }],
        };
      },
    };
  }

  return svg;
}

function categoricalChartSvg(info) {
  const items = info.items;
  const W = 760;
  const L = 190;
  const R = 90;
  const T = 16;
  const B = 24;
  const rowHeight = 32;
  const barHeight = 20;
  const H = Math.max(220, T + B + items.length * rowHeight);
  const plotW = W - L - R;
  const maxCount = Math.max(...items.map((item) => item.count), 1);
  const bars = [];

  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
  chartTitle(
    svg,
    info.label + ' frequency chart',
    'Frequency chart of ' + info.categories + ' categories.'
  );
  svg.appendChild(
    svgEl('line', { x1: L, y1: T, x2: L, y2: H - B, class: 'chart-axis' })
  );

  items.forEach((item, index) => {
    const y = T + index * rowHeight + (rowHeight - barHeight) / 2;
    const barWidth = Math.max(1, (item.count / maxCount) * plotW);
    const label = svgText(
      svg,
      L - 10,
      y + barHeight * 0.72,
      truncateChartLabel(item.label, 28),
      'chart-label-strong',
      'end'
    );
    const labelTitle = svgEl('title');
    labelTitle.textContent = item.label;
    label.appendChild(labelTitle);
    const bar = svgEl('rect', {
      x: L,
      y,
      width: barWidth,
      height: barHeight,
      rx: 3,
      class: 'chart-bar' + (item.other ? ' other' : ''),
    });
    const barTitle = svgEl('title');
    barTitle.textContent = item.label + ': ' + formatCount(item.count);
    bar.appendChild(barTitle);
    svg.appendChild(bar);
    bars.push(bar);
    svgText(svg, L + barWidth + 8, y + barHeight * 0.72, formatCount(item.count), 'chart-value');
  });

  svg.__chartHover = {
    kind: 'bar',
    plotLeft: L,
    plotRight: W - R,
    plotTop: T,
    plotBottom: H - B,
    bars,
    indexAt(point) {
      if (point.x < L || point.x > W - R) return -1;
      const index = Math.floor((point.y - T) / rowHeight);
      return index >= 0 && index < items.length ? index : -1;
    },
    tooltip(index) {
      const item = items[index];
      const rows = [{ label: 'Count', value: formatCount(item.count) }];
      if (info.total) {
        rows.push({
          label: 'Share',
          value: ((item.count / info.total) * 100).toFixed(1) + '%',
        });
      }
      return { title: item.label, rows };
    },
  };

  return svg;
}

const CHART_COLORS = [
  '#3584e4',
  '#2ec27e',
  '#e5a50a',
  '#9141ac',
  '#e01b24',
  '#26a269',
  '#c64600',
  '#1c71d8',
];

function chartColor(index) {
  return CHART_COLORS[index % CHART_COLORS.length];
}

function inferChartX(data, selected) {
  for (const column of selected) {
    const info = analyzeCsvColumn(data, column);
    if (!info || info.type !== 'numeric') return column;
  }
  return 'row';
}

function chartYColumns(data, selected, x) {
  const xColumn = x === 'row' ? null : Number(x);
  return selected.filter((column) => {
    if (xColumn !== null && column === xColumn) return false;
    const info = analyzeCsvColumn(data, column);
    return info && info.type === 'numeric';
  });
}

function populateChartX(data, selected) {
  if (!dom.chartX) return;
  dom.chartX.replaceChildren();

  const rowOption = document.createElement('option');
  rowOption.value = 'row';
  rowOption.textContent = 'Row number';
  dom.chartX.appendChild(rowOption);

  selected.forEach((column) => {
    const option = document.createElement('option');
    option.value = String(column);
    option.textContent = csvColumnLabel(data, column);
    dom.chartX.appendChild(option);
  });

  const valid = new Set(['row', ...selected.map(String)]);
  if (!valid.has(String(state.chartX))) {
    state.chartX = inferChartX(data, selected);
  }
  dom.chartX.value = String(state.chartX);
}

function updateChartLegend(data, yColumns) {
  if (!dom.chartLegend) return;
  dom.chartLegend.replaceChildren();
  if (state.csvColumns.length <= 1 || !yColumns.length) {
    dom.chartLegend.hidden = true;
    return;
  }
  yColumns.forEach((column, index) => {
    const item = document.createElement('span');
    item.className = 'chart-legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'chart-swatch';
    swatch.style.backgroundColor = chartColor(index);
    const label = document.createElement('span');
    label.textContent = csvColumnLabel(data, column);
    item.append(swatch, label);
    dom.chartLegend.appendChild(item);
  });
  dom.chartLegend.hidden = false;
}

function chartEmpty(text) {
  const element = document.createElement('div');
  element.className = 'chart-empty';
  element.textContent = text;
  return element;
}

function multiLineChartSvg(data, selected, x, yColumns) {
  const rows = sortCsvRows(data, state.csvSort);
  if (!rows.length || !yColumns.length) return null;

  const xLabels = rows.map((entry) => {
    if (x === 'row') return String(entry.sourceIndex + 1);
    const raw = entry.cells[x];
    const text = raw === undefined || raw === null ? '' : String(raw).trim();
    return text || '#' + (entry.sourceIndex + 1);
  });

  const series = yColumns.map((column, index) => {
    const points = [];
    rows.forEach((entry, rowIndex) => {
      const raw = entry.cells[column];
      const text = raw === undefined || raw === null ? '' : String(raw).trim();
      if (CSV_NUMERIC_RE.test(text)) {
        points.push({ index: rowIndex, value: Number(text) });
      }
    });
    return {
      column,
      label: csvColumnLabel(data, column),
      color: chartColor(index),
      points,
    };
  });

  const valuesBySeries = series.map(
    (item) => new Map(item.points.map((point) => [point.index, point.value]))
  );

  const values = series.flatMap((item) => item.points.map((point) => point.value));
  if (!values.length) return null;

  const W = 760;
  const H = 360;
  const L = 64;
  const R = 28;
  const T = 24;
  const B = 56;
  const plotW = W - L - R;
  const plotH = H - T - B;

  let min = Math.min(...values);
  let max = Math.max(...values);
  let padding = (max - min) * 0.08;
  if (!padding) padding = Math.max(1, Math.abs(max) * 0.05 || 1);
  const yMin = min - padding;
  const yMax = max + padding;
  const xFor = (index) =>
    rows.length === 1 ? L + plotW / 2 : L + (index / (rows.length - 1)) * plotW;
  const yFor = (value) => T + ((yMax - value) / (yMax - yMin)) * plotH;

  const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
  const xTitle = x === 'row' ? 'Row number' : csvColumnLabel(data, Number(x));
  chartTitle(
    svg,
    xTitle + ' · ' + series.map((item) => item.label).join(', '),
    'Line chart by ' + xTitle + ' in table order.'
  );

  for (let tick = 0; tick <= 4; tick++) {
    const value = yMin + ((yMax - yMin) * tick) / 4;
    const y = yFor(value);
    svg.appendChild(
      svgEl('line', { x1: L, y1: y, x2: W - R, y2: y, class: 'chart-grid' })
    );
    svgText(svg, L - 8, y + 3, chartNumber(value), 'chart-label', 'end');
  }
  svg.appendChild(svgEl('line', { x1: L, y1: T, x2: L, y2: T + plotH, class: 'chart-axis' }));
  svg.appendChild(
    svgEl('line', {
      x1: L,
      y1: T + plotH,
      x2: W - R,
      y2: T + plotH,
      class: 'chart-axis',
    })
  );

  if (series.length === 1 && series[0].points.length > 1) {
    const points = series[0].points;
    const areaPath =
      'M' +
      xFor(points[0].index).toFixed(1) +
      ',' +
      (T + plotH).toFixed(1) +
      ' L' +
      points
        .map((point) => xFor(point.index).toFixed(1) + ',' + yFor(point.value).toFixed(1))
        .join(' L') +
      ' L' +
      xFor(points[points.length - 1].index).toFixed(1) +
      ',' +
      (T + plotH).toFixed(1) +
      ' Z';
    const area = svgEl('path', { d: areaPath, class: 'chart-area' });
    area.style.fill = series[0].color;
    area.style.opacity = '0.1';
    svg.appendChild(area);
  }

  series.forEach((item) => {
    const byIndex = new Map(item.points.map((point) => [point.index, point]));
    let segment = [];
    const flush = () => {
      if (segment.length > 1) {
        const path = svgEl('path', {
          d: segment
            .map(
              (point, index) =>
                (index === 0 ? 'M' : 'L') +
                xFor(point.index).toFixed(1) +
                ',' +
                yFor(point.value).toFixed(1)
            )
            .join(' '),
          class: 'chart-line',
        });
        path.style.stroke = item.color;
        svg.appendChild(path);
      }
      segment = [];
    };
    for (let index = 0; index < rows.length; index++) {
      const point = byIndex.get(index);
      if (point) segment.push(point);
      else flush();
    }
    flush();

    if (rows.length <= 200) {
      item.points.forEach((point) => {
        const circle = svgEl('circle', {
          cx: xFor(point.index),
          cy: yFor(point.value),
          r: 2.6,
          class: 'chart-point',
        });
        circle.style.fill = item.color;
        const title = svgEl('title');
        title.textContent =
          item.label + ' · ' + xLabels[point.index] + ': ' + chartNumber(point.value);
        circle.appendChild(title);
        svg.appendChild(circle);
      });
    }
  });

  const labelIndices = new Set([0, rows.length - 1]);
  const step = Math.max(1, Math.ceil(rows.length / 6));
  for (let index = step; index < rows.length - 1; index += step) {
    labelIndices.add(index);
  }
  Array.from(labelIndices)
    .sort((a, b) => a - b)
    .forEach((index) => {
      const label = svgText(
        svg,
        xFor(index),
        H - B + 22,
        truncateChartLabel(xLabels[index], 20),
        'chart-label',
        'middle'
      );
      const full = svgEl('title');
      full.textContent = xLabels[index];
      label.appendChild(full);
    });

  svg.__chartHover = {
    kind: 'x',
    plotLeft: L,
    plotRight: W - R,
    plotTop: T,
    plotBottom: T + plotH,
    xs: rows.map((_, index) => xFor(index)),
    markerColors: series.map((item) => item.color),
    markersAt(index) {
      return valuesBySeries.map((valuesForSeries) => {
        const value = valuesForSeries.get(index);
        return value === undefined ? null : { x: xFor(index), y: yFor(value) };
      });
    },
    tooltip(index) {
      const title = x === 'row' ? 'Row ' + xLabels[index] : xLabels[index];
      return {
        title,
        rows: series.map((item, seriesIndex) => {
          const value = valuesBySeries[seriesIndex].get(index);
          return {
            label: item.label,
            value: value === undefined ? '—' : chartExact(value),
            color: item.color,
          };
        }),
      };
    },
  };

  return svg;
}

function drawCsvChart() {
  if (!dom.chartOverlay || dom.chartOverlay.hidden) return;
  const data = filteredCsvData(computeCsvData(editor.getValue()));
  const selected = state.csvColumns;
  if (selected.length < 2) return;

  let x = state.chartX;
  if (x !== 'row') {
    const column = Number(x);
    if (!Number.isInteger(column) || column < 0 || column >= data.cols) {
      x = 'row';
    }
  }
  state.chartX = x;

  const yColumns = chartYColumns(data, selected, x);
  const yLabels = yColumns.map((column) => csvColumnLabel(data, column));
  const xLabel = x === 'row' ? 'Row number' : csvColumnLabel(data, Number(x));

  dom.chartSeriesInfo.textContent = yLabels.length
    ? 'Y series: ' + yLabels.join(', ')
    : 'No numeric Y series';

  if (!yColumns.length) {
    dom.chartTitle.textContent = x === 'row' ? 'Column chart' : xLabel;
    dom.chartSubtitle.textContent = 'Line chart · no numeric Y series';
    dom.chartBody.replaceChildren(
      chartEmpty('Choose “Row number” as X or select another numeric column.')
    );
    dom.chartLegend.hidden = true;
    dom.chartNote.textContent =
      'X: ' + xLabel + ' · use Row number as X to plot the selected numeric columns.';
    return;
  }

  const svg = multiLineChartSvg(data, selected, x, yColumns);
  dom.chartTitle.textContent =
    x === 'row'
      ? yLabels.length === 1
        ? yLabels[0]
        : 'Column chart'
      : xLabel;
  dom.chartSubtitle.textContent =
    'Line chart · ' + yLabels.join(', ') + ' · table order';

  if (!svg) {
    dom.chartBody.replaceChildren(chartEmpty('No numeric values to plot.'));
    dom.chartNote.textContent = 'Blank or non-numeric cells are skipped.';
    dom.chartLegend.hidden = true;
    return;
  }

  dom.chartBody.replaceChildren(svg);
  attachChartHover(svg);
  updateChartLegend(data, yColumns);
  dom.chartNote.textContent =
    formatCount(sortCsvRows(data, state.csvSort).length) +
    ' rows · ' +
    formatCount(yColumns.length) +
    ' series · x: ' +
    xLabel +
    ' · table order · blank or non-numeric cells skipped';
}

function openCsvChart() {
  if (state.kind !== 'csv' || !state.hasDoc) return;
  const data = computeCsvData(editor.getValue());
  pruneCsvFilters(data.cols);
  const filtered = filteredCsvData(data);
  state.csvColumns = state.csvColumns.filter(
    (column) => Number.isInteger(column) && column >= 0 && column < data.cols
  );
  const selected = state.csvColumns;
  if (!selected.length) return;

  if (!dom.csvPanel.hidden) closeCsvPanel();
  dom.chartOverlay.hidden = false;
  dom.chartLegend.hidden = true;
  dom.chartLegend.replaceChildren();

  if (selected.length === 1) {
    const column = selected[0];
    const info = analyzeCsvColumn(filtered, column);
    if (!info) {
      closeCsvChart();
      showToast('No chart is available for this column', '', 1800);
      return;
    }
    dom.chartControls.hidden = true;
    dom.chartTitle.textContent = info.label;
    dom.chartSubtitle.textContent =
      info.type === 'numeric'
        ? 'Line chart · numeric values in file order'
        : 'Frequency chart · category counts';
    const svg =
      info.type === 'numeric' ? numericChartSvg(info) : categoricalChartSvg(info);
    dom.chartBody.replaceChildren(svg);
    attachChartHover(svg);

    let note;
    if (info.type === 'numeric') {
      note =
        formatCount(info.values.length) +
        (info.values.length === 1 ? ' numeric value' : ' numeric values');
      if (info.skipped) note += ' · ' + formatCount(info.skipped) + ' non-numeric skipped';
      if (info.blanks) {
        note +=
          ' · ' +
          formatCount(info.blanks) +
          (info.blanks === 1 ? ' blank skipped' : ' blanks skipped');
      }
      if (info.values.length > CSV_CHART_MAX_POINTS) {
        note += ' · showing the first ' + formatCount(CSV_CHART_MAX_POINTS) + ' values';
      }
      note += ' · x-axis: data row';
    } else {
      note =
        formatCount(info.total) +
        ' values · ' +
        formatCount(info.categories) +
        ' categories';
      if (info.grouped) {
        note +=
          ' · ' +
          formatCount(info.grouped) +
          ' smaller categories grouped as Other';
      }
      if (info.blanks) {
        note +=
          ' · ' +
          formatCount(info.blanks) +
          (info.blanks === 1 ? ' blank skipped' : ' blanks skipped');
      }
    }
    note += ' · ' + modLabel() + '-click column headers to compare multiple columns';
    dom.chartNote.textContent = note;
    try { dom.chartClose.focus(); } catch (e) {}
    return;
  }

  const numericSelected = selected.filter((column) => {
    const info = analyzeCsvColumn(filtered, column);
    return info && info.type === 'numeric';
  });
  if (!numericSelected.length) {
    closeCsvChart();
    showToast('No numeric column is selected for the Y axis', '', 1800);
    return;
  }

  state.chartX = inferChartX(filtered, selected);
  dom.chartControls.hidden = false;
  populateChartX(filtered, selected);
  drawCsvChart();
  try { dom.chartClose.focus(); } catch (e) {}
}

function closeCsvChart() {
  if (!dom.chartOverlay) return;
  const wasOpen = !dom.chartOverlay.hidden;
  dom.chartOverlay.hidden = true;
  dom.chartBody.replaceChildren();
  if (wasOpen && dom.csvChartBtn && !dom.csvChartBtn.hidden) {
    try { dom.csvChartBtn.focus({ preventScroll: true }); } catch (e) {}
  }
}

function setupCsvChart() {
  if (!dom.chartOverlay) return;
  dom.chartClose.addEventListener('click', closeCsvChart);
  dom.chartOverlay.addEventListener('click', (event) => {
    if (event.target === dom.chartOverlay) closeCsvChart();
  });
  if (dom.csvChartBtn) {
    dom.csvChartBtn.addEventListener('click', () => openCsvChart());
  }
  if (dom.chartX) {
    dom.chartX.addEventListener('change', () => {
      state.chartX =
        dom.chartX.value === 'row' ? 'row' : Number(dom.chartX.value);
      drawCsvChart();
    });
  }
}

function openShortcuts() {
  if (!dom.lightbox.hidden) closeOverlays();
  if (!dom.csvPanel.hidden) closeCsvPanel();
  if (!dom.chartOverlay.hidden) closeCsvChart();
  closeSettings();
  closeRecentDialog();
  closeNewDocumentPicker();
  dom.shortcuts.hidden = false;
}

function openSettings() {
  if (!dom.settings) return;
  if (!dom.lightbox.hidden) closeOverlays();
  if (!dom.csvPanel.hidden) closeCsvPanel();
  if (!dom.chartOverlay.hidden) closeCsvChart();
  dom.shortcuts.hidden = true;
  closeNewDocumentPicker();
  closeRecentDialog();
  syncAutosaveControl();
  syncFontControls();
  syncBinaryBufferControl();
  syncLanguageControl();
  dom.settings.hidden = false;
  if (dom.autosaveToggle) dom.autosaveToggle.focus({ preventScroll: true });
}

function closeSettings() {
  if (dom.settings) dom.settings.hidden = true;
}

function syncLanguageControl() {
  if (!dom.languageSelect || !window.espI18n) return;
  dom.languageSelect.value = window.espI18n.preference;
}

function sendLanguageToNative() {
  if (!window.espI18n) return;
  native.send('set-ui-language', {
    locale: window.espI18n.locale,
    preference: window.espI18n.preference,
  });
}

function applyLanguagePreference(value) {
  if (!window.espI18n) return;
  window.espI18n.setPreference(value);
  syncLanguageControl();
  sendLanguageToNative();
}

function syncAutosaveControl() {
  if (dom.autosaveToggle) dom.autosaveToggle.checked = autosaveEnabled();
}

function setAutosave(enabled) {
  state.autosave = !!enabled;
  store(STORE.autosave, state.autosave ? '1' : '0');
  syncAutosaveControl();
  if (state.autosave) scheduleAutosave();
  else cancelAutosave();
}

function sanitizeFontFamily(value) {
  return String(value || '')
    .replace(/["'\\]/g, '')
    .trim()
    .slice(0, 120);
}

const GENERIC_FONT_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-monospace',
  'ui-sans-serif',
  'ui-serif',
]);

function fontStack(value, fallback) {
  const text = sanitizeFontFamily(value);
  if (!text) return fallback;
  const families = text
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((name) =>
      GENERIC_FONT_FAMILIES.has(name.toLowerCase()) ? name : `"${name}"`
    );
  return families.length ? families.join(', ') + ', ' + fallback : fallback;
}

function editorFontStack() {
  return fontStack(state.editorFontFamily, 'var(--font-mono)');
}

function previewFontStack() {
  return fontStack(state.previewFontFamily, 'var(--font-text)');
}

function clampFontSize(value, fallback) {
  const size = Number(value);
  if (!Number.isFinite(size)) return fallback;
  return Math.min(32, Math.max(10, Math.round(size * 2) / 2));
}

function applyFontSettings() {
  const root = document.documentElement.style;
  root.setProperty('--editor-font', editorFontStack());
  root.setProperty('--editor-size', state.editorFontSize + 'px');
  root.setProperty('--preview-font', previewFontStack());
  root.setProperty('--preview-size', state.previewFontSize + 'px');
  if (editor) editor.refresh();
  if (isCodeViewKind(state.kind)) {
    renderCodeHighlight();
    scheduleRevealCodeCaret();
  }
}

function syncFontControls() {
  if (dom.editorFontFamily) dom.editorFontFamily.value = state.editorFontFamily;
  if (dom.editorFontSize) dom.editorFontSize.value = String(state.editorFontSize);
  if (dom.previewFontFamily) dom.previewFontFamily.value = state.previewFontFamily;
  if (dom.previewFontSize) dom.previewFontSize.value = String(state.previewFontSize);
}

function jumpToBinaryOffset() {
  const bin = state.binary;
  if (!bin || !dom.binaryOffsetInput) return;
  const offset = parseByteCount(dom.binaryOffsetInput.value);
  if (offset == null) {
    showToast('Enter a valid offset', 'error');
    return;
  }
  revealBinaryOffset(Math.min(offset, Math.max(0, bin.fileSize - 1)), true, 'start');
}

function setupBinaryControls() {
  if (dom.binaryJump) {
    dom.binaryJump.addEventListener('click', jumpToBinaryOffset);
  }
  if (dom.binaryOffsetInput) {
    dom.binaryOffsetInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      jumpToBinaryOffset();
    });
  }
  if (dom.binaryPrevLine) {
    dom.binaryPrevLine.addEventListener('click', () => binaryScrollByRows(-1));
  }
  if (dom.binaryNextLine) {
    dom.binaryNextLine.addEventListener('click', () => binaryScrollByRows(1));
  }
  if (dom.binaryAsText) {
    dom.binaryAsText.addEventListener('click', () => {
      if (state.kind !== 'binary') return;
      native.send('binary-as-text', {});
    });
  }
}

function setupByteEditor() {
  if (dom.byteEditorClose) {
    dom.byteEditorClose.addEventListener('click', closeByteEditor);
  }
  if (dom.byteEditorCancel) {
    dom.byteEditorCancel.addEventListener('click', closeByteEditor);
  }
  if (dom.byteEditorApply) {
    dom.byteEditorApply.addEventListener('click', applyByteEdit);
  }
  if (dom.byteEditorInput) {
    dom.byteEditorInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        applyByteEdit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeByteEditor();
      }
    });
  }
  document.addEventListener('pointerdown', (event) => {
    if (!dom.byteEditor || dom.byteEditor.hidden) return;
    if (dom.byteEditor.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest('[data-byte-offset]')) {
      return;
    }
    closeByteEditor();
  });
}

function syncBinaryBufferControl() {
  if (dom.binaryBufferInput) dom.binaryBufferInput.value = String(state.binaryBufferMB);
}

function setBinaryBufferMB(value) {
  const next = clampBinaryBufferMB(value, state.binaryBufferMB);
  if (next === state.binaryBufferMB) {
    syncBinaryBufferControl();
    return;
  }
  state.binaryBufferMB = next;
  store(STORE.binaryBuffer, String(next));
  native.send('binary-options', { bufferMB: next });
  syncBinaryBufferControl();
  if (state.kind === 'binary' && state.binary) {
    state.binaryLoading = false;
    scheduleBinaryChunk(state.binaryTopOffset, true, true);
  }
}

function setupFontSettings() {
  if (dom.binaryBufferInput) {
    dom.binaryBufferInput.addEventListener('change', () => {
      setBinaryBufferMB(dom.binaryBufferInput.value);
    });
  }
  if (dom.editorFontFamily) {
    dom.editorFontFamily.addEventListener('input', () => {
      state.editorFontFamily = sanitizeFontFamily(dom.editorFontFamily.value);
      store(STORE.editorFontFamily, state.editorFontFamily);
      applyFontSettings();
    });
  }
  if (dom.editorFontSize) {
    dom.editorFontSize.addEventListener('change', () => {
      state.editorFontSize = clampFontSize(dom.editorFontSize.value, state.editorFontSize);
      store(STORE.editorFontSize, state.editorFontSize);
      syncFontControls();
      applyFontSettings();
    });
  }
  if (dom.previewFontFamily) {
    dom.previewFontFamily.addEventListener('input', () => {
      state.previewFontFamily = sanitizeFontFamily(dom.previewFontFamily.value);
      store(STORE.previewFontFamily, state.previewFontFamily);
      applyFontSettings();
    });
  }
  if (dom.previewFontSize) {
    dom.previewFontSize.addEventListener('change', () => {
      state.previewFontSize = clampFontSize(dom.previewFontSize.value, state.previewFontSize);
      store(STORE.previewFontSize, state.previewFontSize);
      syncFontControls();
      applyFontSettings();
    });
  }
  syncFontControls();
  syncBinaryBufferControl();
}

function closeOverlays() {
  if (dom.chartOverlay && !dom.chartOverlay.hidden) closeCsvChart();
  const hadViewer = !dom.lightbox.hidden;
  dom.shortcuts.hidden = true;
  closeSettings();
  dom.lightbox.hidden = true;
  closeNewDocumentPicker();
  closeRecentDialog();
  closeDotPanels();
  closeFootnoteEditor();
  closeFootnotePopup();

  if (hadViewer) {
    endViewerDrag(null);
    dom.viewerContent.replaceChildren();
    dom.viewerContent.style.transform = '';
    dom.viewerContent.style.width = '';
    dom.viewerContent.style.height = '';
    viewer.scale = 1;
    viewer.x = 0;
    viewer.y = 0;
    viewer.moved = false;
    dom.viewerZoomLabel.textContent = '100%';
    const target = viewer.returnFocus;
    viewer.returnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    } else {
      dom.previewPane.focus({ preventScroll: true });
    }
  }
}

function setupOverlays() {
  dom.preview.addEventListener('click', handlePreviewClick);
  dom.preview.addEventListener('change', handleTodoPreviewChange);
  dom.preview.addEventListener('mousedown', handleTodoMouseDown);
  dom.preview.addEventListener('mousedown', handleCsvCellMouseDown);
  dom.preview.addEventListener('input', handleCsvFilterInput);
  dom.preview.addEventListener('keydown', handleCsvFilterKeydown);
  dom.preview.addEventListener('dragstart', handleTodoDragStart);
  dom.preview.addEventListener('dragover', handleTodoDragOver);
  dom.preview.addEventListener('drop', handleTodoDrop);
  dom.preview.addEventListener('dragend', handleTodoDragEnd);
  dom.shortcuts.addEventListener('click', (event) => {
    if (event.target === dom.shortcuts) closeOverlays();
  });
  if (dom.settings) {
    dom.settings.addEventListener('click', (event) => {
      if (event.target === dom.settings) closeSettings();
    });
  }
  if (dom.autosaveToggle) {
    dom.autosaveToggle.addEventListener('change', () => {
      setAutosave(dom.autosaveToggle.checked);
    });
  }
  if (dom.languageSelect) {
    dom.languageSelect.addEventListener('change', () => {
      applyLanguagePreference(dom.languageSelect.value);
    });
  }
  if (dom.statusDocName) {
    dom.statusDocName.addEventListener('click', () => openRecentDialog());
  }
  if (dom.recentOverlay) {
    dom.recentOverlay.addEventListener('click', (event) => {
      if (event.target === dom.recentOverlay) closeRecentDialog();
    });
    dom.recentOverlay.addEventListener('keydown', (event) => {
      if (event.defaultPrevented || dom.recentOverlay.hidden) return;
      const items = Array.from(
        dom.recentDialogList.querySelectorAll('.recent-dialog-item')
      );
      if (!items.length) return;
      const active = document.activeElement;
      let index = items.indexOf(active);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (index === -1) index = event.key === 'ArrowDown' ? -1 : 0;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = (index + step + items.length) % items.length;
        items[next].focus({ preventScroll: false });
        return;
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        items[event.key === 'Home' ? 0 : items.length - 1].focus({ preventScroll: false });
        return;
      }
      if (event.key === 'Enter' && index !== -1) {
        event.preventDefault();
        items[index].click();
      }
    });
  }
  dom.newDocOverlay.addEventListener('click', (event) => {
    if (event.target === dom.newDocOverlay) {
      closeNewDocumentPicker();
      return;
    }
    const option = event.target.closest('[data-new-kind]');
    if (option) {
      chooseNewDocument(option.getAttribute('data-new-kind'));
    }
  });
  document.querySelectorAll('.overlay-close').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      closeOverlays();
    });
  });
  setupViewer();
}

/* ------------------------------------------------------------------ *
 * CSV settings panel
 * ------------------------------------------------------------------ */
function syncCsvControls() {
  if (!dom.csvDelimiter) return;
  const settings = state.csvSettings || CSV_DEFAULTS;
  const delimiter = settings.delimiter;

  if (delimiter === 'auto') {
    dom.csvDelimiter.value = 'auto';
    dom.csvCustomField.hidden = true;
  } else if (delimiter === ',' || delimiter === ';' || delimiter === '\t' || delimiter === '|') {
    dom.csvDelimiter.value = delimiter;
    dom.csvCustomField.hidden = true;
  } else {
    dom.csvDelimiter.value = 'custom';
    dom.csvCustomField.hidden = false;
    dom.csvCustom.value = delimiter || '';
  }

  dom.csvQuote.value = settings.quote;
  dom.csvHeader.checked = !!settings.header;
  dom.csvTrim.checked = !!settings.trim;
  dom.csvSkip.checked = !!settings.skipEmpty;
  dom.csvRowNumbers.checked = !!settings.rowNumbers;
  dom.csvWrap.checked = !!settings.wrap;
  updateCsvPanelNote();
}

function refreshCsvStatsOnly() {
  if (!editor) return;
  const data = computeCsvData(editor.getValue());
  state.csvStats = {
    rows: data.dataRows.length,
    filteredRows: data.dataRows.length,
    cols: data.cols,
    ragged: data.ragged,
    delimiter: data.delimiter,
    header: !!data.header,
    truncatedRows: 0,
    truncatedCols: 0,
  };
  updateCsvPanelNote();
  updateStats();
}

function refreshCsvAfterSettings() {
  if (state.kind !== 'csv' || !state.hasDoc) return;
  state.csvStats = null;
  if (state.mode === 'edit') {
    refreshCsvStatsOnly();
  } else {
    scheduleRender(true);
  }
}

function csvSettingsChanged() {
  saveCsvSettings();
  syncCsvControls();
  refreshCsvAfterSettings();
}

function setCsvPanel(open) {
  if (!dom.csvPanel) return;
  const show = !!open && state.kind === 'csv';
  if (show) closeDotPanels();
  dom.csvPanel.hidden = !show;
  if (dom.csvSettingsBtn) {
    dom.csvSettingsBtn.setAttribute('aria-expanded', String(show));
  }
  if (show) syncCsvControls();
}

function closeCsvPanel() {
  if (!dom.csvPanel) return;
  dom.csvPanel.hidden = true;
  if (dom.csvSettingsBtn) {
    dom.csvSettingsBtn.setAttribute('aria-expanded', 'false');
  }
}

function setupCsvSettings() {
  if (!dom.csvSettingsBtn || !dom.csvPanel) return;

  dom.csvSettingsBtn.addEventListener('click', () => {
    setCsvPanel(dom.csvPanel.hidden);
  });
  dom.csvPanelClose.addEventListener('click', closeCsvPanel);

  dom.csvDelimiter.addEventListener('change', () => {
    const value = dom.csvDelimiter.value;
    state.csvSort = null;
    clearCsvFilters();
    clearCsvSelection();
    if (value === 'custom') {
      dom.csvCustomField.hidden = false;
      state.csvSettings.delimiter = dom.csvCustom.value || ',';
      saveCsvSettings();
      refreshCsvAfterSettings();
    } else {
      dom.csvCustomField.hidden = true;
      state.csvSettings.delimiter = value;
      csvSettingsChanged();
    }
  });

  dom.csvCustom.addEventListener('input', () => {
    state.csvSort = null;
    clearCsvFilters();
    clearCsvSelection();
    state.csvSettings.delimiter = dom.csvCustom.value.slice(0, 3) || ',';
    dom.csvDelimiter.value = 'custom';
    dom.csvCustomField.hidden = false;
    saveCsvSettings();
    refreshCsvAfterSettings();
  });

  dom.csvQuote.addEventListener('change', () => {
    state.csvSort = null;
    clearCsvFilters();
    clearCsvSelection();
    state.csvSettings.quote = dom.csvQuote.value;
    csvSettingsChanged();
  });

  const checks = [
    [dom.csvHeader, 'header'],
    [dom.csvTrim, 'trim'],
    [dom.csvSkip, 'skipEmpty'],
    [dom.csvRowNumbers, 'rowNumbers'],
    [dom.csvWrap, 'wrap'],
  ];
  checks.forEach(([element, key]) => {
    element.addEventListener('change', () => {
      if (key === 'header') {
        state.csvSort = null;
        clearCsvFilters();
        clearCsvSelection();
      }
      state.csvSettings[key] = element.checked;
      csvSettingsChanged();
    });
  });

  dom.csvReset.addEventListener('click', () => {
    state.csvSort = null;
    clearCsvFilters();
    clearCsvSelection();
    state.csvSettings = Object.assign({}, CSV_DEFAULTS);
    saveCsvSettings();
    syncCsvControls();
    refreshCsvAfterSettings();
  });

  document.addEventListener('pointerdown', (event) => {
    if (dom.csvPanel.hidden) return;
    if (dom.csvPanel.contains(event.target)) return;
    if (dom.csvSettingsBtn.contains(event.target)) return;
    closeCsvPanel();
  });

  syncCsvControls();
}

/* ------------------------------------------------------------------ *
 * Code view options
 * ------------------------------------------------------------------ */
function setupCodeControls() {
  if (dom.codeInput) {
    dom.codeInput.addEventListener('input', () => {
      if (!isCodeViewKind(state.kind)) return;
      state.rev++;
      lastEditorInputAt = performance.now();
      if (!state.dirty) {
        state.dirty = true;
        updateDirtyUI();
      }
      scheduleDirtyCheck();
      scheduleStatsUpdate();
      renderCodeTextImmediate(dom.codeInput.value);
      scheduleCodeHighlight();
      scheduleRevealCodeCaret();
      if (state.codePanelOpen) scheduleCodeNavRefresh(false);
    });
    const codeCaretActivity = () => {
      updateCursor();
      scheduleRevealCodeCaret();
    };
    dom.codeInput.addEventListener('click', codeCaretActivity);
    dom.codeInput.addEventListener('click', (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (!codeNavLanguageForCurrent()) return;
      const word = codeNavWordAtText(
        dom.codeInput.value,
        dom.codeInput.selectionStart
      );
      if (!word) return;
      event.preventDefault();
      codeNavGoToDefinitionFromWord(word, {
        caret: codeCursorFromInput(),
      });
    });
    dom.codeInput.addEventListener('keyup', codeCaretActivity);
    dom.codeInput.addEventListener('select', codeCaretActivity);
    dom.codeInput.addEventListener('keydown', handleCodeKeydown);
    dom.codeInput.addEventListener('focus', scheduleRevealCodeCaret);
    document.addEventListener('selectionchange', () => {
      if (document.activeElement === dom.codeInput) scheduleRevealCodeCaret();
    });
  }

  if (dom.codeEncoding) {
    dom.codeEncoding.addEventListener('click', (event) => {
      event.stopPropagation();
      setEncodingMenuOpen(dom.codeEncodingMenu.hidden);
    });
  }
  if (dom.codeEncodingMenu) {
    dom.codeEncodingMenu.addEventListener('click', (event) => {
      const item = event.target.closest('[data-encoding]');
      if (!item) return;
      const encoding = item.dataset.encoding;
      if (!encoding) return;
      state.codeEncoding = encoding;
      native.send('code-options', { encoding: state.codeEncoding });
      syncEncodingMenu();
      setEncodingMenuOpen(false);
      updateStats();
      showToast(
        'Encoding: ' + encodingLabel(state.codeEncoding) + ' · used when saving',
        '',
        1700
      );
      if (dom.codeInput) dom.codeInput.focus();
    });
    document.addEventListener('pointerdown', (event) => {
      if (dom.codeEncodingMenu.hidden) return;
      if (dom.codeEncodingWrap && dom.codeEncodingWrap.contains(event.target)) return;
      setEncodingMenuOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || dom.codeEncodingMenu.hidden) return;
      event.preventDefault();
      setEncodingMenuOpen(false);
      if (dom.codeEncoding) dom.codeEncoding.focus();
    });
  }

  if (dom.codeLanguage) {
    dom.codeLanguage.addEventListener('click', (event) => {
      event.stopPropagation();
      setCodeLanguageMenuOpen(dom.codeLanguageMenu.hidden);
    });
  }
  if (dom.codeLanguageMenu) {
    if (!dom.codeLanguageMenu.dataset.ready) {
      dom.codeLanguageMenu.dataset.ready = '1';
      for (const language of CODE_LANGUAGE_OPTIONS) {
        const item = document.createElement('button');
        item.type = 'button';
        item.setAttribute('role', 'option');
        item.dataset.language = language;
        item.textContent = codeLanguageLabel(language);
        dom.codeLanguageMenu.appendChild(item);
      }
    }
    dom.codeLanguageMenu.addEventListener('click', (event) => {
      const item = event.target.closest('[data-language]');
      if (!item) return;
      setCodeLanguage(item.dataset.language);
      setCodeLanguageMenuOpen(false);
      if (dom.codeInput) dom.codeInput.focus();
    });
    document.addEventListener('pointerdown', (event) => {
      if (dom.codeLanguageMenu.hidden) return;
      if (dom.codeLanguageWrap && dom.codeLanguageWrap.contains(event.target)) return;
      setCodeLanguageMenuOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || dom.codeLanguageMenu.hidden) return;
      event.preventDefault();
      setCodeLanguageMenuOpen(false);
      if (dom.codeLanguage) dom.codeLanguage.focus();
    });
  }

  if (dom.codeWrap) {
    dom.codeWrap.addEventListener('click', () => {
      state.codeWrap = !state.codeWrap;
      store(STORE.codeWrap, state.codeWrap ? '1' : '0');
      applyCodeWrap();
      updateCodeControls();
    });
  }

  if (dom.codeWhitespace) {
    dom.codeWhitespace.addEventListener('click', () => {
      state.codeWhitespace = !state.codeWhitespace;
      store(STORE.codeWhitespace, state.codeWhitespace ? '1' : '0');
      renderCodeHighlight();
      updateCodeControls();
    });
  }

  updateCodeControls();
}

/* ------------------------------------------------------------------ *
 * Document type in the status bar
 * ------------------------------------------------------------------ */
function setupDocTypeControl() {
  if (dom.statusRead) {
    dom.statusRead.addEventListener('click', (event) => {
      event.stopPropagation();
      if (dom.statusRead.disabled) return;
      setDocTypeMenuOpen(dom.docTypeMenu.hidden);
    });
  }
  if (!dom.docTypeMenu) return;
  dom.docTypeMenu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-doc-kind]');
    if (!item) return;
    const kind = item.dataset.docKind;
    setDocTypeMenuOpen(false);
    if (!kind || kind === state.kind) return;
    native.send('set-kind', { kind });
  });
  document.addEventListener('pointerdown', (event) => {
    if (dom.docTypeMenu.hidden) return;
    if (dom.docTypeWrap && dom.docTypeWrap.contains(event.target)) return;
    setDocTypeMenuOpen(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || dom.docTypeMenu.hidden) return;
    event.preventDefault();
    setDocTypeMenuOpen(false);
    if (dom.statusRead) dom.statusRead.focus();
  });
}

function setupFootnotes() {
  if (dom.footnotesBtn) {
    dom.footnotesBtn.addEventListener('click', () => {
      setFootnotesPanelOpen(!state.footnotePanelOpen);
    });
  }
  if (dom.footnotesClose) {
    dom.footnotesClose.addEventListener('click', () => setFootnotesPanelOpen(false));
  }
  if (dom.footnotesAdd) {
    dom.footnotesAdd.addEventListener('mousedown', (event) => event.preventDefault());
    dom.footnotesAdd.addEventListener('click', openNewFootnoteEditor);
  }
  if (dom.footnotesImport) dom.footnotesImport.addEventListener('click', importFootnotes);
  if (dom.footnotesExport) dom.footnotesExport.addEventListener('click', exportFootnotes);
  if (dom.footnoteRecord) dom.footnoteRecord.addEventListener('click', toggleFootnoteRecording);
  if (dom.footnoteSave) dom.footnoteSave.addEventListener('click', saveFootnoteEditor);
  if (dom.footnoteCancel) dom.footnoteCancel.addEventListener('click', closeFootnoteEditor);
  if (dom.footnoteDelete) dom.footnoteDelete.addEventListener('click', deleteFootnoteFromEditor);
  if (dom.footnoteOverlay) {
    dom.footnoteOverlay.addEventListener('click', (event) => {
      if (event.target === dom.footnoteOverlay) closeFootnoteEditor();
    });
  }
  if (dom.preview) {
    dom.preview.addEventListener('click', (event) => {
      const target = event.target.closest &&
        event.target.closest('.footnote-marker, .footnote-highlight');
      if (!target || !dom.preview.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      const id = target.dataset.footnoteId;
      if (id) openFootnotePopup(id, target);
    }, true);
  }
  document.addEventListener('pointerdown', (event) => {
    const popup = document.getElementById('footnote-popup');
    if (!popup || popup.contains(event.target)) return;
    if (event.target.closest && event.target.closest('.footnote-marker, .footnote-highlight')) {
      return;
    }
    closeFootnotePopup();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.getElementById('footnote-popup')) {
      closeFootnotePopup();
    }
  });
}

/* ------------------------------------------------------------------ *
 * jq filter panel
 * ------------------------------------------------------------------ */
function closeJqPanel() {
  if (dom.jqPanel) dom.jqPanel.hidden = true;
}

function openJqPanel() {
  if (state.kind !== 'code' || state.codeLanguage !== 'application/json') return;
  if (dom.csvPanel && !dom.csvPanel.hidden) closeCsvPanel();
  if (dom.chartOverlay && !dom.chartOverlay.hidden) closeCsvChart();
  if (dom.jqPanel) dom.jqPanel.hidden = false;
  if (dom.jqFilter && !dom.jqFilter.value.trim()) {
    dom.jqFilter.value = state.jqFilter || '.';
  }
  if (dom.jqFilter) dom.jqFilter.focus({ preventScroll: true });
}

function runJq() {
  if (state.kind !== 'code' || state.codeLanguage !== 'application/json') return;
  const filter = (dom.jqFilter && dom.jqFilter.value.trim()) || '.';
  state.jqFilter = filter;
  store(STORE.jqFilter, filter);
  const request = ++state.jqRequest;
  if (dom.jqHint) dom.jqHint.hidden = true;
  if (dom.jqOutput) {
    dom.jqOutput.hidden = false;
    dom.jqOutput.textContent = 'Running…';
  }
  if (dom.jqCopy) dom.jqCopy.hidden = true;
  native.send('jq-run', {
    request,
    filter,
    text: currentText(),
  });
}

function setupJqTools() {
  if (dom.jqBtn) {
    dom.jqBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (dom.jqPanel && !dom.jqPanel.hidden) closeJqPanel();
      else openJqPanel();
    });
  }
  if (dom.jqClose) {
    dom.jqClose.addEventListener('click', closeJqPanel);
  }
  if (dom.jqRun) {
    dom.jqRun.addEventListener('click', runJq);
  }
  if (dom.jqFilter) {
    dom.jqFilter.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runJq();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeJqPanel();
      }
    });
  }
  if (dom.jqCopy) {
    dom.jqCopy.addEventListener('click', async () => {
      const output = dom.jqOutput ? dom.jqOutput.textContent : '';
      if (!output) return;
      const ok = await copyText(output);
      dom.jqCopy.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => {
        if (dom.jqCopy) dom.jqCopy.textContent = 'Copy';
      }, 1300);
    });
  }
  document.addEventListener('pointerdown', (event) => {
    if (!dom.jqPanel || dom.jqPanel.hidden) return;
    if (dom.jqPanel.contains(event.target)) return;
    if (dom.jqBtn && dom.jqBtn.contains(event.target)) return;
    closeJqPanel();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !dom.jqPanel || dom.jqPanel.hidden) return;
    event.preventDefault();
    closeJqPanel();
  });
}

/* ------------------------------------------------------------------ *
 * Project sidebar (desktop shells)
 * ------------------------------------------------------------------ */
const PROJECT_FOLDER_ICON =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 9.7V3.2c0-.3.2-.5.5-.5h2.4l1 1.2h4.6c.3 0 .5.2.5.5v5.3c0 .3-.2.5-.5.5H2c-.3 0-.5-.2-.5-.5Z"/></svg>';
const PROJECT_FILE_ICON =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5h3.7L9.5 4.4v6.1H3V1.5Z"/><path d="M6.7 1.5v3h2.8"/></svg>';
const PROJECT_CHEVRON =
  '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="m3.5 2.2 3.2 2.8-3.2 2.8"/></svg>';
const WORKSPACE_CLOSE_ICON =
  '<svg viewBox="0 0 8 8" aria-hidden="true"><path d="m1.6 1.6 4.8 4.8M6.4 1.6 1.6 6.4"/></svg>';
const WORKSPACE_REFRESH_ICON =
  '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M9.6 5A3.7 3.7 0 1 0 9 8.2"/><path d="M9.8 2.4V5H7.2"/></svg>';

function updateSidebarSaveButton(canSave) {
  if (dom.workspaceSaveFile) dom.workspaceSaveFile.disabled = !canSave;
}

function applyProjectSidebar() {
  const hasProject = state.workspace || !!state.project;
  const inlineSidebar = hasProject && state.showSidebar;
  if (dom.projectSidebar) {
    dom.projectSidebar.hidden = !inlineSidebar;
    dom.projectSidebar.classList.toggle(
      'collapsed',
      inlineSidebar && !state.projectOpen && !state.sidebarOnly
    );
  }
  if (dom.projectExpand) {
    dom.projectExpand.hidden = !hasProject || state.projectOpen;
  }
}

function requestProjectDir(path, callback) {
  const id = ++state.projectSeq;
  state.projectDirRequests.set(id, callback);
  native.send('list-dir', { id, path });
}

function renderProjectEntries(list, entries, depth) {
  list.textContent = '';
  if (!entries || !entries.length) {
    const empty = document.createElement('li');
    empty.className = 'project-empty';
    empty.textContent = 'Empty folder';
    list.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const node = document.createElement('li');
    node.className = 'project-node';
    node.dataset.path = entry.path || '';
    node.dataset.dir = entry.dir ? '1' : '0';
    node.dataset.depth = String(depth);

    const row = document.createElement('div');
    row.className = 'project-row';
    row.style.paddingLeft = 6 + depth * 12 + 'px';
    row.classList.toggle(
      'active',
      state.workspace &&
        !entry.dir &&
        !!state.workspaceActivePath &&
        entry.path === state.workspaceActivePath
    );

    const chevron = document.createElement('span');
    chevron.className = 'project-chevron';
    if (entry.dir) chevron.innerHTML = PROJECT_CHEVRON;

    const icon = document.createElement('span');
    icon.className = 'project-icon';
    icon.innerHTML = entry.dir ? PROJECT_FOLDER_ICON : PROJECT_FILE_ICON;

    const name = document.createElement('span');
    name.className = 'project-name';
    name.textContent = entry.name || '';
    name.title = entry.path || '';

    row.appendChild(chevron);
    row.appendChild(icon);
    row.appendChild(name);
    node.appendChild(row);
    if (entry.dir) {
      const children = document.createElement('ul');
      children.className = 'project-children';
      node.appendChild(children);
    }
    list.appendChild(node);
  }
}

function toggleProjectDir(node) {
  const open = !node.classList.contains('open');
  node.classList.toggle('open', open);
  if (!open || node.dataset.loaded === '1') return;
  node.dataset.loaded = '1';
  const children = node.querySelector('.project-children');
  if (!children) return;
  children.textContent = '';
  const loading = document.createElement('li');
  loading.className = 'project-empty';
  loading.textContent = 'Loading…';
  children.appendChild(loading);
  const depth = parseInt(node.dataset.depth || '0', 10) + 1;
  requestProjectDir(node.dataset.path, (entries) => {
    renderProjectEntries(children, entries, depth);
  });
}

function loadProjectRoot() {
  if (!state.project || !dom.projectTree) return;
  dom.projectTree.textContent = '';
  const list = document.createElement('ul');
  list.className = 'project-root';
  dom.projectTree.appendChild(list);
  const loading = document.createElement('li');
  loading.className = 'project-empty';
  loading.textContent = 'Loading…';
  list.appendChild(loading);
  requestProjectDir(state.project.root, (entries) => {
    renderProjectEntries(list, entries, 0);
  });
}

function workspaceCloseButton(label) {
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'workspace-close';
  close.title = `Close ${label}`;
  close.setAttribute('aria-label', `Close ${label}`);
  close.innerHTML = WORKSPACE_CLOSE_ICON;
  return close;
}

function workspaceRefreshButton(label) {
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.className = 'workspace-refresh';
  refresh.title = `Refresh ${label}`;
  refresh.setAttribute('aria-label', `Refresh ${label}`);
  refresh.innerHTML = WORKSPACE_REFRESH_ICON;
  return refresh;
}

function workspaceFileKey(file) {
  if (!file) return '';
  return file.path || file.draftPath || 'tab:' + file.id;
}

function currentWorkspaceTocKey() {
  const direct = state.docPath || state.draftPath;
  if (direct) return direct;
  if (state.workspace && state.workspaceActive) return 'tab:' + state.workspaceActive;
  return '';
}

function workspaceTocCollapseKey(fileKey, entryKey) {
  return fileKey + '\u0000' + (entryKey || '');
}

function buildFlatTocTree(flat, kind) {
  const roots = [];
  const stack = [];
  let counter = 0;
  for (const item of flat || []) {
    const depth = Number.isFinite(item.depth) ? item.depth : 0;
    const node = {
      key: String(counter++),
      kind,
      label: String(item.label || 'Untitled'),
      id: item.id || null,
      line: item.line == null ? null : item.line,
      chapter: item.chapter == null ? null : item.chapter,
      dest: item.dest == null ? null : item.dest,
      url: item.url || null,
      depth,
      children: [],
    };
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

function normalizeNestedToc(items, kind) {
  let counter = 0;
  const walk = (list) =>
    (Array.isArray(list) ? list : []).map((item) => {
      const node = {
        key: String(counter++),
        kind,
        label: String((item && (item.title || item.label)) || 'Untitled'),
        id: null,
        line: null,
        chapter: null,
        dest: item && item.dest != null ? item.dest : null,
        url: (item && item.url) || null,
        depth: 0,
        children: [],
      };
      node.children = walk(item && (item.items || item.children));
      return node;
    });
  return walk(items);
}

function markdownTocFromSource(source) {
  const lines = String(source == null ? '' : source).split('\n');
  const flat = [];
  const used = new Map();
  let fence = null;
  lines.forEach((line, index) => {
    if (fence) {
      if (
        new RegExp('^ {0,3}' + fence.ch + '{' + fence.len + ',}\\s*$').test(line)
      ) {
        fence = null;
      }
      return;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) {
      fence = { ch: open[1][0], len: open[1].length };
      return;
    }
    const match = line.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/);
    if (!match) return;
    const raw = match[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
    if (!raw) return;
    const label =
      raw
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]*>/g, '')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim() || raw;
    const base = slugify(label);
    let id = base;
    let suffix = 2;
    while (used.has(id)) id = base + '-' + suffix++;
    used.set(id, true);
    flat.push({
      id,
      label,
      depth: match[1].length,
      line: index,
    });
  });
  return buildFlatTocTree(flat, 'markdown');
}

function markdownTocFromPreview() {
  if (!dom.preview) return [];
  const flat = [];
  dom.preview.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((heading) => {
    if (heading.closest('.syntax-issues')) return;
    const label =
      Array.from(heading.childNodes)
        .filter(
          (node) =>
            !(
              node.nodeType === 1 &&
              node.classList &&
              node.classList.contains('heading-anchor')
            )
        )
        .map((node) => node.textContent || '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim() || heading.id;
    const lineValue = Number(heading.getAttribute('data-source-line'));
    flat.push({
      id: heading.id,
      label,
      depth: Number(heading.tagName.slice(1)) || 1,
      line: Number.isFinite(lineValue) ? lineValue : null,
    });
  });
  return buildFlatTocTree(flat, 'markdown');
}

function epubWorkspaceToc(reader) {
  const flat = ((reader && reader.toc) || []).map((entry) => ({
    label: entry.label || 'Chapter',
    chapter: entry.index,
    depth: 0,
  }));
  return buildFlatTocTree(flat, 'epub');
}

function pdfWorkspaceToc(reader) {
  return normalizeNestedToc(reader && reader.outline, 'pdf');
}

function tocSignature(tree) {
  const parts = [];
  const walk = (list) => {
    for (const item of list || []) {
      parts.push(
        [item.kind || '', item.label || '', item.id || '', item.chapter == null ? '' : item.chapter].join(
          '\u0001'
        )
      );
      walk(item.children || []);
      parts.push('/');
    }
  };
  walk(tree);
  return parts.join('\u0002');
}

let workspaceTocTimer = null;
let workspaceTocIdle = null;
function cancelWorkspaceTocUpdate() {
  clearTimeout(workspaceTocTimer);
  workspaceTocTimer = null;
  if (workspaceTocIdle != null) {
    if (window.cancelIdleCallback) window.cancelIdleCallback(workspaceTocIdle);
    else clearTimeout(workspaceTocIdle);
    workspaceTocIdle = null;
  }
}

function scheduleWorkspaceTocFromEditor(delay) {
  cancelWorkspaceTocUpdate();
  if (!editor || state.kind !== 'markdown' || state.mode !== 'edit') return;
  workspaceTocTimer = setTimeout(() => {
    workspaceTocTimer = null;
    const run = () => {
      workspaceTocIdle = null;
      if (!editor || state.kind !== 'markdown' || state.mode !== 'edit') return;
      updateWorkspaceDocumentToc(markdownTocFromSource(editor.getValue()));
    };
    if (window.requestIdleCallback) {
      workspaceTocIdle = window.requestIdleCallback(
        (deadline) => {
          if (!deadline.didTimeout && deadline.timeRemaining() < 2) {
            scheduleWorkspaceTocFromEditor(80);
            return;
          }
          run();
        },
        { timeout: 600 }
      );
    } else {
      run();
    }
  }, delay == null ? 320 : delay);
}

function updateWorkspaceDocumentToc(tree) {
  const key = currentWorkspaceTocKey();
  if (!key) return;
  const next = Array.isArray(tree) ? tree : [];
  state.workspaceTocs.set(key, next);
  const signature = tocSignature(next);
  if (state.workspaceTocSignatures.get(key) !== signature) {
    state.workspaceTocSignatures.set(key, signature);
    if (!state.sidebarOnly && (state.nativeSidebar || state.splitSidebar)) {
      native.send('workspace-toc', { key, entries: next });
    }
    if (state.workspace) renderWorkspaceFiles();
  }
  tryNavigatePendingWorkspaceToc();
}

function findWorkspaceTocEntry(entries, key) {
  for (const entry of entries || []) {
    if (String(entry.key) === String(key)) return entry;
    const found = findWorkspaceTocEntry(entry.children, key);
    if (found) return found;
  }
  return null;
}

function scrollPreviewToHeading(id) {
  if (!id || !dom.preview) return false;
  const target = Array.from(
    dom.preview.querySelectorAll('h1,h2,h3,h4,h5,h6')
  ).find((heading) => heading.id === id);
  if (!target) return false;
  const pane = dom.previewPane;
  const paneRect = pane.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  pane.scrollTop += rect.top - paneRect.top - 16;
  return true;
}

function navigateWorkspaceTocEntry(entry) {
  if (!entry) return;
  if (entry.kind === 'markdown' && state.kind === 'markdown') {
    if (entry.line != null && editor) {
      const line = Math.max(0, Math.min(editor.lastLine(), Number(entry.line) || 0));
      editor.setCursor({ line, ch: 0 });
      if (state.mode !== 'preview') {
        editor.scrollIntoView({ line, ch: 0 }, 80);
      }
    }
    if (entry.id && dom.preview && state.mode !== 'edit') {
      if (!scrollPreviewToHeading(entry.id)) {
        state.pendingPreviewHeading = entry.id;
        window.setTimeout(() => {
          if (
            state.pendingPreviewHeading === entry.id &&
            scrollPreviewToHeading(entry.id)
          ) {
            state.pendingPreviewHeading = null;
          }
        }, 100);
      } else {
        state.pendingPreviewHeading = null;
      }
    }
    return;
  }
  if (entry.kind === 'epub' && state.kind === 'epub') {
    const reader = state.reader;
    if (!reader || reader.kind !== 'epub') return;
    const index = Number(entry.chapter);
    if (!Number.isFinite(index)) return;
    epubGoToChapter(reader, index);
    if (reader.tocSelect) reader.tocSelect.value = String(index);
    return;
  }
  if (entry.kind === 'pdf' && state.kind === 'pdf') {
    const reader = state.reader;
    if (!reader || reader.kind !== 'pdf') return;
    if (entry.url) {
      native.send('open-external', { uri: entry.url });
      return;
    }
    pdfResolveDestination(reader, entry.dest)
      .then((page) => {
        if (state.reader !== reader) return;
        scrollToPdfPage(
          reader,
          Math.max(0, Math.min(reader.numPages - 1, page - 1))
        );
      })
      .catch(() => {});
  }
}

function activateWorkspaceTocEntry(file, entryKey) {
  if (!file) return;
  if (state.sidebarOnly && state.nativeSidebar) {
    const tabId = Number(file.id);
    native.send('select-tab', { tab: tabId, text: '' });
    native.send('open-workspace-toc', { tab: tabId, key: entryKey || '' });
    return;
  }
  const fileKey = workspaceFileKey(file);
  const entry = findWorkspaceTocEntry(state.workspaceTocs.get(fileKey), entryKey);
  if (!entry) return;
  const active =
    Number(file.id) === Number(state.workspaceActive) || file.active === true;
  if (!active) {
    state.pendingWorkspaceToc = { fileKey, entryKey };
    native.send('select-tab', {
      tab: Number(file.id),
      text: currentText(),
    });
    return;
  }
  navigateWorkspaceTocEntry(entry);
}

function tryNavigatePendingWorkspaceToc() {
  const pending = state.pendingWorkspaceToc;
  if (!pending) return;
  const key = currentWorkspaceTocKey();
  if (!key || (pending.fileKey && key !== pending.fileKey)) return;
  const entry = findWorkspaceTocEntry(state.workspaceTocs.get(key), pending.entryKey);
  if (!entry) return;
  state.pendingWorkspaceToc = null;
  navigateWorkspaceTocEntry(entry);
}

function renderWorkspaceTocEntries(host, fileKey, tabId, entries, depth) {
  for (const entry of entries || []) {
    const node = document.createElement('li');
    node.className = 'project-node workspace-toc-node';
    const hasChildren = Array.isArray(entry.children) && entry.children.length > 0;
    const open =
      hasChildren &&
      !state.workspaceTocCollapsed.has(workspaceTocCollapseKey(fileKey, entry.key));
    node.classList.toggle('open', !!open);

    const row = document.createElement('div');
    row.className = 'project-row workspace-toc-row';
    row.dataset.tab = String(tabId);
    row.dataset.tocKey = entry.key;
    row.tabIndex = 0;
    row.setAttribute('role', 'treeitem');
    row.style.paddingLeft = 16 + depth * 12 + 'px';
    if (hasChildren) row.setAttribute('aria-expanded', String(!!open));
    const chevron = document.createElement('span');
    chevron.className = 'project-chevron' + (hasChildren ? ' has-children' : '');
    if (hasChildren) chevron.innerHTML = PROJECT_CHEVRON;
    const label = document.createElement('span');
    label.className = 'project-name';
    label.textContent = entry.label || 'Untitled';
    label.title = entry.label || '';
    row.append(chevron, label);
    node.appendChild(row);
    if (hasChildren) {
      const children = document.createElement('ul');
      children.className = 'project-children workspace-toc';
      renderWorkspaceTocEntries(children, fileKey, tabId, entry.children, depth + 1);
      node.appendChild(children);
    }
    host.appendChild(node);
  }
}

function workspaceTocRenderSignature(tree, fileKey) {
  const parts = [];
  const walk = (list) => {
    for (const entry of list || []) {
      parts.push(String(entry.key == null ? '' : entry.key));
      const hasChildren = Array.isArray(entry.children) && entry.children.length > 0;
      if (hasChildren) {
        parts.push(
          state.workspaceTocCollapsed.has(workspaceTocCollapseKey(fileKey, entry.key))
            ? '0'
            : '1'
        );
        walk(entry.children);
      }
      parts.push('/');
    }
  };
  walk(tree);
  return parts.join('\u0001');
}

function buildWorkspaceFileNode(file, fileKey, toc, hasToc, fileOpen) {
  const node = document.createElement('div');
  node.className = 'project-node workspace-file-node';
  node.dataset.fileId = String(file.id);
  node.classList.toggle('open', fileOpen);

  const row = document.createElement('div');
  row.className = 'project-row workspace-file';
  row.dataset.tab = String(file.id);
  row.dataset.path = file.path || '';
  row.tabIndex = 0;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-selected', String(!!file.active));
  if (hasToc) row.setAttribute('aria-expanded', String(fileOpen));
  row.classList.toggle('active', !!file.active);
  row.classList.toggle('preview', !!file.preview);

  const chevron = document.createElement('span');
  chevron.className = 'project-chevron' + (hasToc ? ' has-children' : '');
  if (hasToc) chevron.innerHTML = PROJECT_CHEVRON;
  const icon = document.createElement('span');
  icon.className = 'project-icon';
  icon.innerHTML = PROJECT_FILE_ICON;
  const name = document.createElement('span');
  name.className = 'project-name';
  name.textContent = (file.dirty ? '• ' : '') + (file.title || 'Untitled');
  name.title = file.tooltip || file.path || name.textContent;
  row.append(chevron, icon, name, workspaceCloseButton(file.title || 'file'));
  node.appendChild(row);

  if (hasToc) {
    const children = document.createElement('ul');
    children.className = 'project-children workspace-toc';
    renderWorkspaceTocEntries(children, fileKey, file.id, toc, 1);
    node.appendChild(children);
  }
  return node;
}

function renderWorkspaceFiles() {
  if (!state.showSidebar) return;
  const host = dom.workspaceFiles;
  const section = dom.workspaceFilesSection;
  if (!host || !section) return;
  const files = Array.isArray(state.workspaceFiles) ? state.workspaceFiles : [];
  section.hidden = files.length === 0;
  const existing = new Map();
  for (const child of Array.from(host.children)) {
    if (child.classList.contains('workspace-file-node') && child.dataset.fileId) {
      existing.set(child.dataset.fileId, child);
    }
  }
  const currentChildren = Array.from(host.children);
  const desired = [];
  for (const file of files) {
    const fileKey = workspaceFileKey(file);
    const toc = state.workspaceTocs.get(fileKey) || [];
    const hasToc = toc.length > 0;
    const fileOpen =
      hasToc &&
      !state.workspaceTocCollapsed.has(workspaceTocCollapseKey(fileKey, ''));
    const signature = [
      file.id,
      file.title || '',
      file.dirty ? 1 : 0,
      file.preview ? 1 : 0,
      fileKey,
      file.tooltip || '',
      fileOpen ? 1 : 0,
      tocSignature(toc),
      workspaceTocRenderSignature(toc, fileKey),
    ].join('\u0001');
    const idKey = String(file.id);
    let node = existing.get(idKey);
    if (!node || node.dataset.signature !== signature) {
      const next = buildWorkspaceFileNode(file, fileKey, toc, hasToc, fileOpen);
      next.dataset.signature = signature;
      if (node) node.replaceWith(next);
      node = next;
    }
    desired.push(node);
  }
  const desiredSet = new Set(desired);
  for (const child of currentChildren) {
    if (!desiredSet.has(child)) child.remove();
  }
  const ordered = Array.from(host.children);
  if (
    ordered.length !== desired.length ||
    desired.some((node, index) => node !== ordered[index])
  ) {
    for (const node of desired) host.appendChild(node);
  }
  host.dataset.rendered = '1';
  updateWorkspaceActive();
}

function restoreWorkspaceOpenFolders(container, depth, openPaths) {
  for (const child of Array.from(container.children)) {
    if (!child.classList || !child.classList.contains('project-node')) continue;
    if (child.dataset.dir !== '1' || !openPaths.has(child.dataset.path)) continue;
    child.classList.add('open');
    const row = child.querySelector(':scope > .project-row');
    if (row) row.setAttribute('aria-expanded', 'true');
    const children = child.querySelector(':scope > .project-children');
    if (!children) continue;
    child.dataset.loaded = '1';
    children.textContent = '';
    const loading = document.createElement('li');
    loading.className = 'project-empty';
    loading.textContent = 'Loading…';
    children.appendChild(loading);
    requestProjectDir(child.dataset.path, (entries) => {
      renderProjectEntries(children, entries, depth + 1);
      restoreWorkspaceOpenFolders(children, depth + 1, openPaths);
      updateWorkspaceActive();
    });
  }
}

function refreshWorkspaceRoot(node) {
  const children = node.querySelector('.workspace-root-children');
  if (!children) return;
  const openPaths = new Set();
  children.querySelectorAll('.project-node.open').forEach((child) => {
    if (child.dataset.path) openPaths.add(child.dataset.path);
  });
  node.dataset.loaded = '1';
  children.textContent = '';
  const loading = document.createElement('li');
  loading.className = 'project-empty';
  loading.textContent = 'Loading…';
  children.appendChild(loading);
  requestProjectDir(node.dataset.path, (entries) => {
    renderProjectEntries(children, entries, 1);
    restoreWorkspaceOpenFolders(children, 1, openPaths);
    updateWorkspaceActive();
  });
}

function loadWorkspaceRootChildren(node) {
  if (node.dataset.loaded === '1') return;
  const children = node.querySelector('.workspace-root-children');
  if (!children) return;
  node.dataset.loaded = '1';
  children.textContent = '';
  const loading = document.createElement('li');
  loading.className = 'project-empty';
  loading.textContent = 'Loading…';
  children.appendChild(loading);
  requestProjectDir(node.dataset.path, (entries) => {
    renderProjectEntries(children, entries, 1);
    updateWorkspaceActive();
  });
}

function workspaceRootElement(root) {
  const node = document.createElement('div');
  node.className = 'project-node workspace-root';
  node.dataset.path = root.path || '';
  node.dataset.dir = '1';
  node.dataset.depth = '0';
  node.dataset.root = '1';
  const open = !state.workspaceCollapsed.has(root.path);
  node.classList.toggle('open', open);

  const row = document.createElement('div');
  row.className = 'project-row workspace-root-row';
  row.dataset.path = root.path || '';
  row.tabIndex = 0;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-expanded', String(open));

  const chevron = document.createElement('span');
  chevron.className = 'project-chevron';
  chevron.innerHTML = PROJECT_CHEVRON;
  const icon = document.createElement('span');
  icon.className = 'project-icon';
  icon.innerHTML = PROJECT_FOLDER_ICON;
  const name = document.createElement('span');
  name.className = 'project-name';
  name.textContent = root.name || root.path || '';
  name.title = root.path || '';
  row.append(
    chevron,
    icon,
    name,
    workspaceRefreshButton(root.name || 'folder'),
    workspaceCloseButton(root.name || 'folder')
  );
  const children = document.createElement('ul');
  children.className = 'project-children workspace-root-children';
  node.append(row, children);
  return node;
}

function updateWorkspaceActive() {
  if (!state.workspace || !state.showSidebar) return;
  if (dom.workspaceFiles) {
    dom.workspaceFiles.querySelectorAll('.workspace-file').forEach((row) => {
      const active = Number(row.dataset.tab) === Number(state.workspaceActive);
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', String(active));
    });
  }
  if (dom.workspaceRoots) {
    dom.workspaceRoots
      .querySelectorAll('.project-node[data-dir="0"]')
      .forEach((node) => {
        const row = node.firstElementChild;
        if (!row || !row.classList.contains('project-row')) return;
        row.classList.toggle(
          'active',
          !!state.workspaceActivePath &&
            node.dataset.path === state.workspaceActivePath
        );
      });
  }
}

function renderWorkspaceRoots(force) {
  const host = dom.workspaceRoots;
  if (!host) return;
  const roots = Array.isArray(state.roots) ? state.roots : [];
  const currentRoots = new Set(roots.map((root) => root.path));
  for (const path of state.workspaceCollapsed) {
    if (!currentRoots.has(path)) state.workspaceCollapsed.delete(path);
  }
  const signature = roots.map((root) => root.path).join('\n');
  if (
    !force &&
    signature === state.workspaceRootSignature &&
    host.dataset.rendered === '1' &&
    host.childElementCount === roots.length
  ) {
    updateWorkspaceActive();
    return;
  }
  state.workspaceRootSignature = signature;
  host.textContent = '';
  host.dataset.rendered = '1';
  for (const root of roots) {
    const node = workspaceRootElement(root);
    host.appendChild(node);
    if (node.classList.contains('open')) loadWorkspaceRootChildren(node);
  }
  updateWorkspaceActive();
}

function renderWorkspace() {
  if (!state.workspace || !state.showSidebar) return;
  if (dom.projectTitle) dom.projectTitle.textContent = '';
  const files = Array.isArray(state.workspaceFiles) ? state.workspaceFiles : [];
  const roots = Array.isArray(state.roots) ? state.roots : [];
  if (dom.workspaceFilesSection) dom.workspaceFilesSection.hidden = files.length === 0;
  if (dom.workspaceFoldersSection) dom.workspaceFoldersSection.hidden = roots.length === 0;
  if (dom.workspaceEmpty) dom.workspaceEmpty.hidden = files.length > 0 || roots.length > 0;
  renderWorkspaceFiles();
  renderWorkspaceRoots(false);
  applyProjectSidebar();
}

function handleWorkspaceTreeClick(event) {
  if (!state.workspace) return;
  const refresh = event.target.closest('.workspace-refresh');
  if (refresh) {
    event.preventDefault();
    event.stopPropagation();
    const rootRow = refresh.closest('.workspace-root-row');
    const node = rootRow && rootRow.parentElement;
    if (node) refreshWorkspaceRoot(node);
    return;
  }
  const close = event.target.closest('.workspace-close');
  if (close) {
    event.preventDefault();
    event.stopPropagation();
    const fileRow = close.closest('.workspace-file');
    if (fileRow) {
      native.send('close-tab', {
        tab: Number(fileRow.dataset.tab),
        text: currentText(),
      });
      return;
    }
    const rootRow = close.closest('.workspace-root-row');
    if (rootRow) {
      native.send('close-root', { path: rootRow.dataset.path });
    }
    return;
  }
  const tocRow = event.target.closest('.workspace-toc-row');
  if (tocRow) {
    event.preventDefault();
    if (event.target.closest('.project-chevron.has-children')) {
      const tabId = Number(tocRow.dataset.tab);
      const file = state.workspaceFiles.find((item) => Number(item.id) === tabId);
      if (file) {
        const key = workspaceTocCollapseKey(
          workspaceFileKey(file),
          tocRow.dataset.tocKey
        );
        if (state.workspaceTocCollapsed.has(key)) state.workspaceTocCollapsed.delete(key);
        else state.workspaceTocCollapsed.add(key);
        renderWorkspaceFiles();
      }
      return;
    }
    const tabId = Number(tocRow.dataset.tab);
    const file = state.workspaceFiles.find((item) => Number(item.id) === tabId);
    if (file) activateWorkspaceTocEntry(file, tocRow.dataset.tocKey || '');
    return;
  }
  const tocToggle = event.target.closest('.workspace-file .project-chevron.has-children');
  if (tocToggle) {
    event.preventDefault();
    const row = tocToggle.closest('.workspace-file');
    const tabId = Number(row && row.dataset.tab);
    const file = state.workspaceFiles.find((item) => Number(item.id) === tabId);
    if (file) {
      const key = workspaceTocCollapseKey(workspaceFileKey(file), '');
      if (state.workspaceTocCollapsed.has(key)) state.workspaceTocCollapsed.delete(key);
      else state.workspaceTocCollapsed.add(key);
      renderWorkspaceFiles();
    }
    return;
  }
  const fileRow = event.target.closest('.workspace-file');
  if (fileRow) {
    event.preventDefault();
    native.send('select-tab', {
      tab: Number(fileRow.dataset.tab),
      text: currentText(),
    });
    return;
  }
  const rootRow = event.target.closest('.workspace-root-row');
  if (rootRow) {
    event.preventDefault();
    const node = rootRow.parentElement;
    const open = !node.classList.contains('open');
    node.classList.toggle('open', open);
    rootRow.setAttribute('aria-expanded', String(open));
    if (open) {
      state.workspaceCollapsed.delete(node.dataset.path);
      loadWorkspaceRootChildren(node);
    } else {
      state.workspaceCollapsed.add(node.dataset.path);
    }
    return;
  }
  const row = event.target.closest('.project-row');
  const node = row && row.parentElement;
  if (!row || !node) return;
  if (node.dataset.dir === '1') {
    toggleProjectDir(node);
    return;
  }
  event.preventDefault();
  native.send('open-path', {
    path: node.dataset.path,
    preview: true,
    text: currentText(),
  });
}

function handleWorkspaceTreeKeydown(event) {
  if (!state.workspace) return;
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const target = event.target;
  if (target.closest('.workspace-close, .workspace-refresh')) return;
  const tocRow = target.closest('.workspace-toc-row');
  if (tocRow) {
    event.preventDefault();
    const tabId = Number(tocRow.dataset.tab);
    const file = state.workspaceFiles.find((item) => Number(item.id) === tabId);
    if (file) activateWorkspaceTocEntry(file, tocRow.dataset.tocKey || '');
    return;
  }
  if (target.classList.contains('workspace-file')) {
    event.preventDefault();
    native.send('select-tab', {
      tab: Number(target.dataset.tab),
      text: currentText(),
    });
    return;
  }
  if (target.classList.contains('workspace-root-row')) {
    event.preventDefault();
    target.click();
  }
}

function renderProjectSidebar() {
  if (state.workspace) {
    if (!state.showSidebar) {
      applyProjectSidebar();
      return;
    }
    renderWorkspace();
    return;
  }
  if (dom.projectTitle) {
    dom.projectTitle.textContent = state.project ? state.project.name : '';
  }
  applyProjectSidebar();
  if (state.project) loadProjectRoot();
}

function setupProjectSidebar() {
  const setSidebarOpen = (open) => {
    if (state.workspace) {
      if (!state.nativeSidebar) {
        state.projectOpen = !!open;
        applyProjectSidebar();
      }
      native.send('sidebar-set', { open: !!open });
      return;
    }
    state.projectOpen = !!open;
    store(STORE.projectSidebar, state.projectOpen ? '1' : '0');
    applyProjectSidebar();
  };
  if (dom.projectCollapse) {
    dom.projectCollapse.addEventListener('click', () => setSidebarOpen(false));
  }
  if (dom.projectExpand) {
    dom.projectExpand.addEventListener('click', () => setSidebarOpen(true));
  }
  if (dom.projectRefresh) {
    dom.projectRefresh.addEventListener('click', () => {
      if (state.workspace) renderWorkspaceRoots(true);
      else loadProjectRoot();
    });
  }
  if (dom.projectTree) {
    dom.projectTree.addEventListener('click', (event) => {
      if (state.workspace) return;
      if (event.detail > 1) return;
      const row = event.target.closest('.project-row');
      const node = row && row.parentElement;
      if (!row || !node) return;
      if (node.dataset.dir === '1') {
        toggleProjectDir(node);
        return;
      }
      event.preventDefault();
      native.send('open-path', { path: node.dataset.path, preview: true, text: currentText() });
    });
    dom.projectTree.addEventListener('dblclick', (event) => {
      if (state.workspace) return;
      const row = event.target.closest('.project-row');
      const node = row && row.parentElement;
      if (!row || !node || node.dataset.dir === '1') return;
      event.preventDefault();
      native.send('open-path', { path: node.dataset.path, preview: false, text: currentText() });
    });
  }
  if (dom.workspaceNewFile) {
    dom.workspaceNewFile.addEventListener('click', () =>
      native.send('new-request', { kind: 'text' })
    );
  }
  if (dom.workspaceOpenFile) {
    dom.workspaceOpenFile.addEventListener('click', () => native.send('open-request'));
  }
  if (dom.sidebarResize) {
    dom.sidebarResize.addEventListener('pointerdown', (event) => {
      if (!isWindowsPlatform()) return;
      event.preventDefault();
      native.send('sidebar-resize-start', {});
    });
  }
  if (dom.workspaceOpenFolder) {
    dom.workspaceOpenFolder.addEventListener('click', () =>
      native.send('open-folder-request')
    );
  }
  if (dom.projectTree) {
    dom.projectTree.addEventListener('click', handleWorkspaceTreeClick);
    dom.projectTree.addEventListener('keydown', handleWorkspaceTreeKeydown);
    dom.projectTree.addEventListener('dblclick', (event) => {
      if (!state.workspace) return;
      if (event.target.closest('.workspace-close')) return;
      const fileRow = event.target.closest('.workspace-file');
      if (!fileRow) return;
      event.preventDefault();
      native.send('keep-tab', { tab: Number(fileRow.dataset.tab) });
    });
  }
  applyProjectSidebar();
}

/* ------------------------------------------------------------------ *
 * Project tabs (stable shell)
 * ------------------------------------------------------------------ */
function renderProjectTabs() {
  const host = dom.projectTabs;
  if (!host) return;
  if (state.workspace) {
    host.hidden = true;
    host.textContent = '';
    document.body.classList.remove('project-mode');
    return;
  }
  const show = !!state.project && state.projectTabs.length > 0;
  host.hidden = !show;
  document.body.classList.toggle('project-mode', show);
  if (!show) {
    host.textContent = '';
    return;
  }
  host.textContent = '';
  for (const tab of state.projectTabs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'project-tab';
    button.dataset.tab = String(tab.id);
    button.setAttribute('role', 'tab');
    button.setAttribute(
      'aria-selected',
      String(Number(tab.id) === Number(state.projectActive))
    );
    if (Number(tab.id) === Number(state.projectActive)) {
      button.classList.add('active');
    }
    if (tab.preview) button.classList.add('preview');
    if (tab.pinned) button.classList.add('pinned');
    button.dataset.pinned = tab.pinned ? '1' : '0';
    button.draggable = true;
    button.title = tab.pinned ? `Pinned — ${tab.title || 'Untitled'}` : tab.title || '';

    if (tab.pinned) {
      const pin = document.createElement('span');
      pin.className = 'tab-pin-icon';
      pin.setAttribute('aria-hidden', 'true');
      pin.innerHTML =
        '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 1.5h3l-.5 2.8 1.5 1.5-.2.7H3.7l-.2-.7 1.5-1.5z"/><path d="M6 6.5V11"/></svg>';
      button.appendChild(pin);
    }

    if (tab.dirty) {
      const dot = document.createElement('span');
      dot.className = 'project-tab-dirty';
      dot.setAttribute('aria-label', 'Unsaved');
      button.appendChild(dot);
    }

    const title = document.createElement('span');
    title.className = 'project-tab-title';
    title.textContent = tab.title || 'Untitled';
    button.appendChild(title);

    if (!tab.pinned) {
      const close = document.createElement('span');
      close.className = 'project-tab-close';
      close.dataset.close = String(tab.id);
      close.setAttribute('role', 'button');
      close.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
      close.innerHTML =
        '<svg viewBox="0 0 8 8" aria-hidden="true"><path d="m1.6 1.6 4.8 4.8M6.4 1.6 1.6 6.4"/></svg>';
      button.appendChild(close);
    }
    host.appendChild(button);
  }
  const active = host.querySelector('.project-tab.active');
  if (active && active.scrollIntoView) {
    active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function setupProjectTabs() {
  if (!dom.projectTabs) return;
  dom.projectTabs.addEventListener('click', (event) => {
    const close = event.target.closest('.project-tab-close');
    const tab = event.target.closest('.project-tab');
    if (!tab) return;
    event.preventDefault();
    if (close) {
      event.stopPropagation();
      if (tab.dataset.pinned !== '1') {
        native.send('close-tab', {
          tab: Number(close.dataset.close),
          text: currentText(),
        });
      }
      return;
    }
    native.send('select-tab', {
      tab: Number(tab.dataset.tab),
      text: currentText(),
    });
  });
  dom.projectTabs.addEventListener(
    'auxclick',
    (event) => {
      if (event.button !== 1) return;
      const tab = event.target.closest('.project-tab');
      if (!tab) return;
      event.preventDefault();
      if (tab.dataset.pinned === '1') return;
      native.send('close-tab', {
        tab: Number(tab.dataset.tab),
        text: currentText(),
      });
    },
    { passive: false }
  );
  bindStripTabDrag(dom.projectTabs, 'project');
  renderProjectTabs();
}

/* ------------------------------------------------------------------ *
 * Breadcrumbs
 * ------------------------------------------------------------------ */
function normalizePathText(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

function projectRelativeParts(root, path) {
  const base = normalizePathText(root);
  const full = normalizePathText(path);
  if (!base || !full) return null;
  if (full === base) return { base, parts: [] };
  if (!full.startsWith(base + '/')) return null;
  return {
    base,
    parts: full
      .slice(base.length + 1)
      .split('/')
      .filter(Boolean),
  };
}

function hideBreadcrumbs() {
  if (dom.breadcrumbs) dom.breadcrumbs.hidden = true;
  closeBreadcrumbMenu();
}

function renderBreadcrumbs() {
  if (!dom.breadcrumbs) return;
  const root =
    state.docProjectRoot || (state.project ? state.project.root : '') || '';
  if (!state.hasDoc || !state.docPath || !root) {
    hideBreadcrumbs();
    return;
  }
  const relative = projectRelativeParts(root, state.docPath);
  if (!relative || !relative.parts.length) {
    hideBreadcrumbs();
    return;
  }

  dom.breadcrumbs.hidden = false;
  dom.breadcrumbs.textContent = '';

  const rootName =
    (state.project && state.project.name) ||
    relative.base.split('/').filter(Boolean).pop() ||
    'Project';
  dom.breadcrumbs.appendChild(
    breadcrumbButton(rootName, relative.base, 'Project folder')
  );

  let accumulated = relative.base;
  relative.parts.forEach((part, index) => {
    accumulated += '/' + part;
    const separator = document.createElement('span');
    separator.className = 'crumb-sep';
    separator.textContent = '›';
    dom.breadcrumbs.appendChild(separator);
    if (index === relative.parts.length - 1) {
      const current = document.createElement('span');
      current.className = 'crumb current';
      current.textContent = part;
      current.title = state.docPath;
      dom.breadcrumbs.appendChild(current);
      return;
    }
    dom.breadcrumbs.appendChild(breadcrumbButton(part, accumulated, accumulated));
  });

  closeBreadcrumbMenu();
}

function breadcrumbButton(label, path, title) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'crumb';
  button.textContent = label;
  button.title = title || path;
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    openBreadcrumbMenu(path, button);
  });
  return button;
}

function closeBreadcrumbMenu() {
  state.breadcrumbMenuOpen = false;
  state.breadcrumbFolder = null;
  if (dom.breadcrumbMenu) dom.breadcrumbMenu.hidden = true;
}

function positionBreadcrumbMenu(anchor) {
  if (!dom.appMain || !dom.breadcrumbMenu || !anchor) return;
  const main = dom.appMain.getBoundingClientRect();
  const rect = anchor.getBoundingClientRect();
  const menu = dom.breadcrumbMenu;
  menu.style.left = '0px';
  menu.style.bottom = '0px';
  const width = menu.offsetWidth;
  let left = rect.left - main.left;
  left = Math.max(8, Math.min(left, Math.max(8, main.width - width - 8)));
  const bottom = main.bottom - rect.top + 6;
  menu.style.left = left + 'px';
  menu.style.bottom = bottom + 'px';
}

function openBreadcrumbMenu(folder, anchor) {
  if (!dom.breadcrumbMenu) return;
  state.breadcrumbMenuOpen = true;
  state.breadcrumbFolder = folder;
  dom.breadcrumbMenu.hidden = false;
  dom.breadcrumbMenu.textContent = '';
  const loading = document.createElement('div');
  loading.className = 'breadcrumb-empty';
  loading.textContent = 'Loading…';
  dom.breadcrumbMenu.appendChild(loading);
  positionBreadcrumbMenu(anchor);

  requestProjectDir(folder, (entries) => {
    if (!state.breadcrumbMenuOpen || state.breadcrumbFolder !== folder) return;
    dom.breadcrumbMenu.textContent = '';
    const files = (entries || []).filter((entry) => !entry.dir);
    if (!files.length) {
      const empty = document.createElement('div');
      empty.className = 'breadcrumb-empty';
      empty.textContent = 'No files in this folder';
      dom.breadcrumbMenu.appendChild(empty);
    } else {
      for (const entry of files) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = entry.name || entry.path;
        button.title = entry.path || '';
        button.addEventListener('click', () => {
          closeBreadcrumbMenu();
          native.send('open-path', { path: entry.path, preview: true, text: currentText() });
        });
        dom.breadcrumbMenu.appendChild(button);
      }
    }
    positionBreadcrumbMenu(anchor);
  });
}

function setupBreadcrumbs() {
  if (!dom.breadcrumbMenu) return;
  document.addEventListener('pointerdown', (event) => {
    if (dom.breadcrumbMenu.hidden) return;
    if (dom.breadcrumbMenu.contains(event.target)) return;
    if (event.target.closest && event.target.closest('.crumb')) return;
    closeBreadcrumbMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || dom.breadcrumbMenu.hidden) return;
    event.preventDefault();
    closeBreadcrumbMenu();
  });
  window.addEventListener('resize', () => {
    if (dom.breadcrumbMenu && !dom.breadcrumbMenu.hidden) {
      closeBreadcrumbMenu();
    }
  });
}

/* ------------------------------------------------------------------ *
 * Welcome
 * ------------------------------------------------------------------ */
function renderRecents(recents) {
  dom.recentList.textContent = '';
  if (!recents || !recents.length) {
    dom.recentsBlock.hidden = true;
    return;
  }
  dom.recentsBlock.hidden = false;
  recents.forEach((item) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = item.path || item.name;
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = item.name;
    const dir = document.createElement('span');
    dir.className = 'recent-dir';
    dir.textContent = item.dir;
    btn.append(name, dir);
    btn.addEventListener('click', () => native.send('open-path', { path: item.path }));
    li.appendChild(btn);
    dom.recentList.appendChild(li);
  });
}

function renderRecentDialog() {
  if (!dom.recentDialogList) return;
  const open = !!(dom.recentOverlay && !dom.recentOverlay.hidden);
  const previousItems = Array.from(
    dom.recentDialogList.querySelectorAll('.recent-dialog-item')
  );
  const previousIndex = previousItems.indexOf(document.activeElement);
  dom.recentDialogList.textContent = '';
  const recents = Array.isArray(state.recents) ? state.recents : [];
  if (!recents.length) {
    if (dom.recentEmpty) dom.recentEmpty.hidden = false;
    return;
  }
  if (dom.recentEmpty) dom.recentEmpty.hidden = true;
  recents.forEach((item) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-dialog-item';
    btn.title = item.path || item.name;
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = item.name || item.path;
    const path = document.createElement('span');
    path.className = 'recent-dir';
    path.textContent = item.path || item.dir || '';
    btn.append(name, path);
    btn.addEventListener('click', () => {
      closeRecentDialog();
      native.send('open-path', { path: item.path });
    });
    li.appendChild(btn);
    dom.recentDialogList.appendChild(li);
  });
  if (open) {
    const items = Array.from(
      dom.recentDialogList.querySelectorAll('.recent-dialog-item')
    );
    if (items.length) {
      const targetIndex = previousIndex >= 0 ? Math.min(previousIndex, items.length - 1) : 0;
      items[targetIndex].focus({ preventScroll: true });
    }
  }
}

function openRecentDialog() {
  if (!dom.recentOverlay) return;
  if (!dom.lightbox.hidden) closeOverlays();
  if (dom.csvPanel && !dom.csvPanel.hidden) closeCsvPanel();
  if (dom.chartOverlay && !dom.chartOverlay.hidden) closeCsvChart();
  closeSettings();
  dom.shortcuts.hidden = true;
  closeNewDocumentPicker();
  renderRecentDialog();
  dom.recentOverlay.hidden = false;
  native.send('recents-request');
  const first = dom.recentDialogList && dom.recentDialogList.querySelector('button');
  if (first) first.focus({ preventScroll: true });
}

function closeRecentDialog() {
  if (dom.recentOverlay) dom.recentOverlay.hidden = true;
}

/* ------------------------------------------------------------------ *
 * Document lifecycle (called from the native shell)
 * ------------------------------------------------------------------ */
function showWelcomeScreen() {
  if (state.hasDoc) return;
  state.image = null;
  state.imageSize = null;
  state.imageError = '';
  document.body.classList.remove('document-image');
  hideBreadcrumbs();
  closeJqPanel();
  closePreviewSearch();
  closeEditorSearch();
  closeByteEditor();
  if (dom.binaryControls) dom.binaryControls.hidden = true;
  if (bootRevealTimer !== null) {
    clearTimeout(bootRevealTimer);
    bootRevealTimer = null;
  }
  document.body.classList.remove('booting');
  document.body.classList.add('empty');
  resetReaderViewer();
  state.codePanelOpen = false;
  state.pendingCodeReveal = null;
  codeNavResetDocumentState();
  codeNavSyncUI();
  closeFootnoteEditor();
  closeFootnotePopup();
  state.footnotes = [];
  state.footnoteKey = null;
  state.footnoteLoadedFor = null;
  renderFootnotesPanel();
  applyFootnoteMarkers();
  updateStatusDocName();
  dom.welcome.hidden = false;
  if (dom.newWelcome || dom.openWelcome) {
    const primary = dom.newWelcome || dom.openWelcome;
    setTimeout(() => { if (!state.hasDoc) primary.focus(); }, 30);
  }
}

function openNewDocumentPicker() {
  if (!dom.newDocOverlay) return;
  if (!dom.lightbox.hidden || !dom.shortcuts.hidden || (dom.chartOverlay && !dom.chartOverlay.hidden)) {
    closeOverlays();
  }
  closeRecentDialog();
  dom.newDocOverlay.hidden = false;
  const first = dom.newDocOverlay.querySelector('.new-doc-option');
  if (first) first.focus({ preventScroll: true });
}

function closeNewDocumentPicker() {
  if (dom.newDocOverlay) dom.newDocOverlay.hidden = true;
}

function chooseNewDocument(kind) {
  closeNewDocumentPicker();
  native.send('new-request', { kind, text: currentText() });
}

function activeUndoEditor() {
  if (companionFocused() && companionEditor) return companionEditor;
  return editor;
}

function undoDocument() {
  if (isCodeViewKind(state.kind) && dom.codeInput) {
    dom.codeInput.focus();
    document.execCommand('undo');
    return;
  }
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') &&
    !active.closest('.CodeMirror')
  ) {
    document.execCommand('undo');
    return;
  }
  const target = activeUndoEditor();
  if (!target) return;
  target.focus();
  target.undo();
}

function redoDocument() {
  if (isCodeViewKind(state.kind) && dom.codeInput) {
    dom.codeInput.focus();
    document.execCommand('redo');
    return;
  }
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') &&
    !active.closest('.CodeMirror')
  ) {
    document.execCommand('redo');
    return;
  }
  const target = activeUndoEditor();
  if (!target) return;
  target.focus();
  target.redo();
}

window.mdtool = {
  init(payload) {
    const data = payload || {};
    if (bootRevealTimer !== null) {
      clearTimeout(bootRevealTimer);
      bootRevealTimer = null;
    }
    document.documentElement.dataset.platform =
      data.platform === 'macos' ? 'mac' : data.platform === 'windows' ? 'windows' : 'linux';
    if (window.espI18n) {
      window.espI18n.setPlatform(document.documentElement.dataset.platform || '');
    }
    sendLanguageToNative();
    setupChrome();
    setupWindowResize();
    applyTopInset(data.topInset);
    state.systemTheme = data.systemTheme === 'dark' ? 'dark' : 'light';
    state.cwdHref = data.cwdHref || '';
    state.workspace = data.workspace === true;
    state.sidebarOnly = data.sidebarOnly === true;
    state.showSidebar = data.showSidebar !== false;
    state.splitSidebar = data.splitSidebar === true;
    state.nativeSidebar = data.nativeSidebar === true;
    if (typeof data.sidebarOpen === 'boolean') {
      state.projectOpen = data.sidebarOpen;
    }
    document.body.classList.toggle('sidebar-only', state.sidebarOnly);
    document.body.classList.toggle('no-sidebar', !state.showSidebar);
    updateWindowResizeHandles();
    state.roots = Array.isArray(data.roots) ? data.roots.slice() : [];
    state.project =
      !state.workspace && data.project && data.project.root
        ? {
            root: String(data.project.root),
            name: String(data.project.name || 'Project'),
          }
        : null;
    if (!state.baseHref) dom.base.href = state.cwdHref;

    // A tab joins the window with the window's current mode, theme and zoom,
    // not whatever localStorage happened to contain when that page booted.
    if (['edit', 'split', 'preview'].includes(data.mode)) {
      applyMode(data.mode, { persist: false, notify: false });
    }
    if (data.theme === 'light' || data.theme === 'dark') {
      applyTheme(data.theme, { persist: false, notify: false });
    }
    const zoom = Number(data.zoom);
    if (Number.isFinite(zoom)) {
      state.zoom = Math.min(3, Math.max(0.6, zoom));
    }

    const themeMode = adoptThemeMode();
    if (themeMode === 'system') {
      applyTheme(state.systemTheme, { persist: false, notify: false });
    } else {
      // An explicit theme from a previous session: update the native chrome so
      // the window follows it.
      applyTheme(themeMode, { persist: false, notify: !state.sidebarOnly });
    }

    state.recents = Array.isArray(data.recents) ? data.recents.slice() : [];
    if (state.sidebarOnly) {
      document.body.classList.remove('empty', 'booting');
      const workspace = data.workspaceData || {};
      if (Array.isArray(workspace.roots)) state.roots = workspace.roots;
      if (Array.isArray(workspace.files)) state.workspaceFiles = workspace.files;
      state.workspaceActive = Number(workspace.active) || 0;
      state.workspaceActivePath = workspace.activePath || null;
      if (Array.isArray(data.tocs)) {
        for (const toc of data.tocs) {
          if (!toc || !toc.key) continue;
          const entries = Array.isArray(toc.entries) ? toc.entries : [];
          state.workspaceTocs.set(String(toc.key), entries);
          state.workspaceTocSignatures.set(String(toc.key), tocSignature(entries));
        }
      }
      renderProjectSidebar();
      updateSidebarSaveButton(data.canSave === true);
      updateWindowResizeHandles();
      return;
    }
    renderRecents(state.recents);
    sendUiState();
    sendZoomState();
    renderChrome();
    renderProjectSidebar();
    renderProjectTabs();
    if (data.welcome === false) showDocumentLoading();
    if (data.welcome !== false) showWelcomeScreen();
  },

  setUiState(payload) {
    applyChromeState(payload || {});
  },

  setRecents(payload) {
    const data = payload || {};
    state.recents = Array.isArray(data.recents) ? data.recents.slice() : [];
    renderRecents(state.recents);
    if (dom.recentOverlay && !dom.recentOverlay.hidden) renderRecentDialog();
  },

  setMaximized(value) {
    chromeState.maximized = value === true;
    renderChrome();
    updateWindowResizeHandles();
  },

  projectDir(payload) {
    const data = payload || {};
    const id = Number(data.id);
    const callback = state.projectDirRequests.get(id);
    if (!callback) return;
    state.projectDirRequests.delete(id);
    callback(Array.isArray(data.entries) ? data.entries : []);
  },

  setProjectTabs(payload) {
    const data = payload || {};
    state.projectTabs = Array.isArray(data.tabs) ? data.tabs : [];
    state.projectActive = Number(data.active) || 0;
    renderProjectTabs();
  },

  setWorkspace(payload) {
    const data = payload || {};
    if (Array.isArray(data.roots)) {
      state.roots = data.roots;
    }
    state.workspaceFiles = Array.isArray(data.files) ? data.files : [];
    state.workspaceActive = Number(data.active) || 0;
    state.workspaceActivePath = data.activePath || null;
    renderWorkspace();
  },

  setWorkspaceToc(payload) {
    const data = payload || {};
    const key = String(data.key || '');
    if (!key) return;
    const entries = Array.isArray(data.entries) ? data.entries : [];
    state.workspaceTocs.set(key, entries);
    const signature = tocSignature(entries);
    if (state.workspaceTocSignatures.get(key) !== signature) {
      state.workspaceTocSignatures.set(key, signature);
      if (state.workspace) renderWorkspaceFiles();
    }
  },

  openWorkspaceTocEntry(payload) {
    const data = payload || {};
    const key = String(data.key == null ? '' : data.key);
    const entries = state.workspaceTocs.get(currentWorkspaceTocKey()) || [];
    const entry = findWorkspaceTocEntry(entries, key);
    if (entry) {
      state.pendingWorkspaceToc = null;
      navigateWorkspaceTocEntry(entry);
    } else {
      state.pendingWorkspaceToc = { fileKey: null, entryKey: key };
    }
  },

  setSidebarOpen(payload) {
    const data = payload || {};
    state.projectOpen = data.open !== false;
    applyProjectSidebar();
    updateWindowResizeHandles();
  },

  setSidebarState(payload) {
    const data = payload || {};
    updateSidebarSaveButton(data.canSave === true);
  },

  setSidebarAnimating(payload) {
    const data = payload || {};
    state.sidebarAnimating = data.animating === true;
    if (!state.sidebarAnimating && state.pendingResizeRefresh) {
      state.pendingResizeRefresh = false;
      window.requestAnimationFrame(() => {
        if (!state.sidebarAnimating) handleViewportResize();
      });
    }
  },

  jqResult(payload) {
    const data = payload || {};
    const request = Number(data.request) || 0;
    if (request !== state.jqRequest) return;
    if (data.ok) {
      if (dom.jqHint) dom.jqHint.hidden = true;
      if (dom.jqOutput) {
        dom.jqOutput.hidden = false;
        dom.jqOutput.textContent = data.output || '(no output)';
      }
      if (dom.jqCopy) dom.jqCopy.hidden = false;
    } else {
      if (dom.jqHint) {
        dom.jqHint.hidden = false;
        dom.jqHint.textContent = data.error || 'jq failed';
      }
      if (dom.jqOutput) dom.jqOutput.hidden = true;
      if (dom.jqCopy) dom.jqCopy.hidden = true;
    }
  },

  hexData(payload) {
    if (state.kind !== 'binary') return;
    const data = payload || {};
    const bin = binaryFromPayload(data);
    if (bin.request !== state.binaryRequest) return;
    state.binary = bin;
    state.binaryLoading = false;
    if (state.binaryEditPending === bin.request) {
      state.binaryEditPending = null;
      if (bin.error) {
        setByteEditorHint(bin.error, true);
        if (dom.byteEditorApply) dom.byteEditorApply.disabled = false;
      } else {
        closeByteEditor();
        showToast('Bytes updated', '', 1200);
      }
    }
    if (Object.prototype.hasOwnProperty.call(data, 'image')) {
      state.image = imageFromPayload(data.image);
      if (state.image) {
        state.imageSize = null;
        state.imageError = '';
        if (imageView) imageView.img.dataset.key = '';
        if (state.mode !== 'edit') renderImagePreview();
        // A late hex response must not build the hidden hex view when the
        // document is showing only its image.
        if (state.mode === 'preview') {
          updateStats();
          return;
        }
      } else {
        document.body.classList.remove('document-image');
      }
    }
    if (state.binaryDom) updateBinaryView();
    else renderBinaryPreview();
    updateStats();
  },

  binaryEditError(payload) {
    const data = payload || {};
    const request = Number(data.request) || 0;
    if (request !== state.binaryEditPending) return;
    state.binaryEditPending = null;
    if (dom.byteEditorApply) dom.byteEditorApply.disabled = false;
    setByteEditorHint(data.error || 'Could not update bytes', true);
  },

  hexSearchResult(payload) {
    if (state.kind !== 'binary') return;
    const data = payload || {};
    const request = Number(data.request) || 0;
    if (request !== state.binarySearchRequest) return;
    const search = state.binarySearch;
    if (data.error) {
      setBinarySearchStatus(String(data.error), 'error');
      return;
    }
    if (data.ok) {
      const offset = Number(data.offset) || 0;
      const length = Number(data.length) || 0;
      state.binaryMatch = { offset, length };
      setBinarySearchStatus('Match at 0x' + offset.toString(16), 'match');
      revealBinaryOffset(offset, true);
      updateBinaryView();
      return;
    }
    if (data.notFound && search && !search.wrapped && search.start > 0) {
      search.wrapped = true;
      search.start = 0;
      const next = ++state.binarySearchRequest;
      setBinarySearchStatus('Searching from start\u2026', '');
      window.setTimeout(() => {
        native.send('hex-search', {
          request: next,
          query: search.query,
          mode: search.mode,
          start: 0,
        });
      }, 0);
      return;
    }
    setBinarySearchStatus('Not found', 'error');
  },

  loadDocument(doc) {
    const data = doc || {};
    // The native shell resends the companion (if any) right after the document.
    state.companion = null;
    state.runScripts = false;
    if (bootRevealTimer !== null) {
      clearTimeout(bootRevealTimer);
      bootRevealTimer = null;
    }
    if (!dom.lightbox.hidden) closeOverlays();
    closeJqPanel();
    cancelWorkspaceTocUpdate();
    resetReaderViewer();
    codeNavResetDocumentState();
    const load = showDocumentLoading();
    state.pendingDocLoad = load;
    const preserve = data.preserve === true;
    const oldCursor = editor ? editor.getCursor() : null;
    const oldScroll = editor ? editor.getScrollInfo().top : 0;
    const oldPreviewTop = dom.previewPane.scrollTop;
    const oldCodeSelection = dom.codeInput
      ? [dom.codeInput.selectionStart, dom.codeInput.selectionEnd]
      : null;
    const oldCodeScroll = dom.codeScroll ? dom.codeScroll.scrollTop : 0;

    state.hasDoc = true;
    state.taskFocus = null;
    state.docPath = data.path || null;
    if (state.workspace) {
      state.workspaceActivePath = data.path || null;
      updateWorkspaceActive();
    }
    state.draftPath = data.draftPath || null;
    state.docName = data.name || 'Untitled';
    state.docProjectRoot =
      data.projectRoot || (state.project ? state.project.root : '') || '';
    state.baseHref = data.baseHref || state.cwdHref || '';
    dom.base.href = state.baseHref;
    loadFootnotesForCurrentDocument(true);
    const kind =
      data.kind === 'csv'
        ? 'csv'
        : data.kind === 'todo'
          ? 'todo'
          : data.kind === 'dot'
            ? 'dot'
            : data.kind === 'code'
              ? 'code'
              : data.kind === 'text'
                ? 'text'
                : data.kind === 'binary'
                  ? 'binary'
                  : data.kind === 'html'
                    ? 'html'
                    : data.kind === 'pdf'
                      ? 'pdf'
                      : data.kind === 'epub'
                        ? 'epub'
                        : data.kind === 'cbz'
                          ? 'cbz'
                          : 'markdown';
    state.codeLanguage = data.language || 'text';
    state.codeEncoding = data.encoding || 'utf-8';
    const previousImage = state.image;
    state.image = imageFromPayload(data.image);
    const sameImage = !!(state.image && previousImage && state.image.src === previousImage.src);
    state.imageSize = null;
    state.imageError = '';
    if (imageView) imageView.img.dataset.key = '';
    if (kind === 'binary') {
      closeByteEditor();
      state.binary = binaryFromPayload(data);
      state.binaryRequest = state.binary.request;
      state.binaryTopOffset = 0;
      state.binaryLoading = false;
      state.binaryDom = null;
      state.binaryEditPending = null;
      state.binaryMatch = null;
      state.binarySearch = null;
      state.binarySearchStatus = null;
      state.binarySearchRequest = 0;
      state.binarySearchQuery = '';
      state.binarySearchMode = 'text';
      if (state.binaryTimer) {
        clearTimeout(state.binaryTimer);
        state.binaryTimer = null;
      }
    } else {
      state.binary = null;
      state.binaryMatch = null;
      state.binaryLoading = false;
    }
    const previousKind = state.kind;
    if (isCodeViewKind(kind) && !isCodeViewKind(previousKind) && !state.image) {
      state.modeBeforeCode = state.mode;
    }
    if (!preserve) state.todoDraft = '';
    if (kind !== 'todo') {
      state.todoQuery = '';
      state.todoDom = null;
    }
    setDocumentKind(kind);
    if (isReaderKind(kind)) {
      loadReaderDocument(kind);
    }
    if (state.image) {
      state.modeBeforeCode = null;
      const openedAsText = previousKind === 'binary' && isCodeViewKind(kind);
      const nextMode = openedAsText
        ? 'edit'
        : preserve || sameImage
          ? state.mode
          : 'preview';
      applyMode(nextMode, { persist: false, notify: false });
    } else if (isCodeViewKind(kind)) {
      applyMode('edit', { persist: false, notify: false });
    } else if (kind === 'binary') {
      state.modeBeforeCode = null;
      applyMode('preview', { persist: false, notify: false });
    } else if (isReaderKind(kind)) {
      state.modeBeforeCode = null;
      applyMode('preview', { persist: false, notify: false });
    } else if (isCodeViewKind(previousKind) && state.modeBeforeCode) {
      const restore = state.modeBeforeCode;
      state.modeBeforeCode = null;
      applyMode(restore, { persist: false, notify: false });
    }

    document.body.classList.remove('empty');
    document.body.classList.remove('booting');
    dom.welcome.hidden = true;
    dom.banner.hidden = true;

    const content = data.content == null ? '' : data.content;
    if (isCodeViewKind(kind)) {
      setCodeValue(content, preserve, oldCodeSelection, oldCodeScroll);
    } else {
      clearDiagnosticMarks();
      hideEditorCompletion();
      editor.setValue(kind === 'binary' ? '' : content);
      editor.clearHistory();
    }
    state.savedText =
      kind === 'binary'
        ? ''
        : data.savedText == null
          ? content
          : String(data.savedText);
    state.pendingSave = null;
    state.dirty = kind === 'binary' ? false : content !== state.savedText;
    state.rev++;
    cancelAutosave();
    updateDirtyUI();
    updateStats();
    if (kind === 'markdown') scheduleMarkdownDiagnostics(0);
    if (kind === 'markdown') {
      updateWorkspaceDocumentToc(markdownTocFromSource(content));
    } else if (kind !== 'epub' && kind !== 'pdf') {
      updateWorkspaceDocumentToc([]);
    }

    if (preserve) {
      if (!isCodeViewKind(kind)) {
        if (oldCursor) editor.setCursor(oldCursor);
        state.pendingPreviewScroll = oldPreviewTop;
        window.requestAnimationFrame(() => {
          if (oldScroll) editor.scrollTo(null, oldScroll);
          editor.refresh();
        });
      }
    } else {
      state.resetScroll = true;
      state.pendingPreviewScroll = null;
      if (isCodeViewKind(kind)) {
        if (dom.codeInput) {
          dom.codeInput.selectionStart = 0;
          dom.codeInput.selectionEnd = 0;
        }
        if (dom.codeScroll) {
          dom.codeScroll.scrollTop = 0;
          dom.codeScroll.scrollLeft = 0;
        }
      } else {
        editor.setCursor({ line: 0, ch: 0 });
        editor.scrollTo(0, 0);
      }
      dom.previewPane.scrollTop = 0;
      dom.previewPane.scrollLeft = 0;
    }

    updateCursor();
    codeNavSyncUI();
    const pendingReveal = codeNavTakePendingReveal(state.docPath);
    if (state.codePanelOpen) scheduleCodeNavRefresh(true);
    if (
      pendingReveal &&
      kind !== 'binary' &&
      !isReaderKind(kind)
    ) {
      window.requestAnimationFrame(() => {
        setTimeout(() => {
          codeNavJumpToLocation({
            line: pendingReveal.line,
            column: pendingReveal.column,
          });
        }, 40);
      });
    }
    renderBreadcrumbs();
    if ((state.image || !isCodeViewKind(kind)) && state.mode !== 'edit') scheduleRender(true);

    sendUiState();
    native.send('changed', { dirty: state.dirty });

    window.requestAnimationFrame(() => {
      if (isCodeViewKind(kind)) {
        renderCodeHighlight();
        ensureCodeHighlighter().then(() => {
          window.requestAnimationFrame(() => completePendingDocumentLoad(load));
        });
        if (state.mode === 'edit' && dom.codeInput) dom.codeInput.focus();
        else if (state.mode !== 'edit') dom.previewPane.focus();
        return;
      }
      if (kind === 'binary') {
        if (state.mode !== 'preview' && !state.binaryDom) renderBinaryPreview();
        if (state.mode === 'edit' && state.binaryDom && state.binaryDom.scroll) {
          state.binaryDom.scroll.focus({ preventScroll: true });
        } else {
          dom.previewPane.focus();
        }
        if (!state.image || state.mode === 'edit') {
          window.requestAnimationFrame(() => completePendingDocumentLoad(load));
        }
        return;
      }
      if (isReaderKind(kind)) {
        return;
      }
      editor.refresh();
      if (state.mode === 'edit') editor.focus();
      else if (state.mode === 'preview') dom.previewPane.focus();
      else editor.focus();
      if (state.mode === 'edit') {
        window.requestAnimationFrame(() => completePendingDocumentLoad(load));
      }
    });
  },

  companionLoaded(payload) {
    loadCompanion(payload);
  },

  companionSaved(payload) {
    applyCompanionSaved(payload);
  },

  companionClosed() {
    clearCompanionLocal();
  },

  saveCompanionNow() {
    saveCompanion(true);
  },

  markSaved(payload) {
    const data = payload || {};
    const oldPath = state.docPath;
    const oldFootnoteKey = state.docPath || state.draftPath || null;
    // savedText is exactly what reached disk. If the user typed while the save
    // was in flight, the editor is newer and stays dirty, so autosave can catch
    // up with another pass.
    if (state.pendingSave) {
      state.savedText = state.pendingSave.text;
    } else {
      state.savedText = currentText();
    }
    state.pendingSave = null;

    const nextKind =
      data.kind === 'csv'
        ? 'csv'
        : data.kind === 'todo'
          ? 'todo'
          : data.kind === 'dot'
            ? 'dot'
            : data.kind === 'code'
              ? 'code'
              : data.kind === 'text'
                ? 'text'
                : data.kind === 'html'
                  ? 'html'
                  : (data.kind === 'markdown' ? 'markdown' : state.kind);
    const kindChanged = nextKind !== state.kind;
    if (data.encoding) {
      state.codeEncoding = data.encoding;
    }
    if (data.language) state.codeLanguage = data.language;
    updateCodeControls();

    state.draftPath = data.draftPath || null;
    if (data.path) {
      state.docPath = data.path;
      state.docName = data.name || state.docName;
      if (data.projectRoot) state.docProjectRoot = data.projectRoot;
      if (data.baseHref) {
        state.baseHref = data.baseHref;
        dom.base.href = data.baseHref;
      }
    }
    const newFootnoteKey = state.docPath || state.draftPath || null;
    if (
      newFootnoteKey &&
      oldFootnoteKey !== newFootnoteKey &&
      (oldFootnoteKey || state.footnotes.length)
    ) {
      state.footnoteKey = newFootnoteKey;
      state.footnoteLoadedFor = null;
      state.footnotes = [];
      renderFootnotesPanel();
      applyFootnoteMarkers();
      nativeRequest('footnotes-move', {
        from: oldFootnoteKey || '',
        to: newFootnoteKey,
      })
        .then(() => {
          if (currentFootnoteKey() === newFootnoteKey) {
            loadFootnotesForCurrentDocument(true);
          }
        })
        .catch((error) => {
          showToast('Could not move footnotes: ' + error.message, 'error');
        });
    }
    if (Object.prototype.hasOwnProperty.call(data, 'image')) {
      state.image = imageFromPayload(data.image);
      state.imageSize = null;
      state.imageError = '';
      if (imageView) imageView.img.dataset.key = '';
      if (state.image) {
        document.body.classList.add('document-image');
        if (state.mode !== 'edit') renderImagePreview();
      } else {
        document.body.classList.remove('document-image');
      }
      updateStats();
    }
    renderBreadcrumbs();

    if (kindChanged) {
      switchDocumentKind(nextKind);
    } else if (data.path && data.path !== oldPath && state.kind === 'csv') {
      state.csvSort = null;
      clearCsvFilters();
      clearCsvSelection();
    }
    state.dirty = currentText() !== state.savedText;
    dom.banner.hidden = true;
    native.send('changed', { dirty: state.dirty });
    if (state.dirty) {
      if (state.kind === 'todo' && (state.draftPath || (state.docPath && autosaveEnabled()))) {
        if (dom.statusDirty) dom.statusDirty.hidden = true;
        requestImmediateTodoSave();
      } else {
        updateDirtyUI();
        scheduleAutosave();
      }
    } else {
      updateDirtyUI();
      cancelAutosave();
    }

    if (kindChanged || (data.path && data.path !== oldPath)) {
      updateStats();
      scheduleRender(true);
    }
  },

  kindChanged(payload) {
    const data = payload || {};
    if (!state.hasDoc || state.docPath) return;
    if (!DOC_TYPE_OPTIONS.includes(data.kind)) return;
    const changed = data.kind !== state.kind;
    if (data.name) state.docName = data.name;
    if (data.language) state.codeLanguage = data.language;
    if (changed) {
      switchDocumentKind(data.kind);
      if (data.kind === 'markdown') {
        scheduleMarkdownDiagnostics(0);
        updateWorkspaceDocumentToc(markdownTocFromSource(currentText()));
      } else if (data.kind !== 'epub' && data.kind !== 'pdf') {
        updateWorkspaceDocumentToc([]);
      }
      scheduleRender(true);
    }
    updateDirtyUI();
    updateStats();
  },

  footnoteResult(payload) {
    settleNativeRequest(payload);
  },

  getContent(forSave) {
    const text = currentText();
    if (forSave === true) state.pendingSave = { text, rev: state.rev };
    return JSON.stringify({ text, rev: state.rev });
  },

  setTheme(payload) {
    const theme = payload && payload.theme;
    if (theme === 'light' || theme === 'dark') {
      applyTheme(theme, { persist: false, notify: false });
    }
  },

  setZoomState(payload) {
    const level = Number(payload && payload.level);
    if (Number.isFinite(level)) {
      state.zoom = Math.min(3, Math.max(0.6, level));
    }
  },

  setTopInset(payload) {
    applyTopInset(payload && payload.inset);
  },

  setViewMode(payload) {
    if (payload && payload.mode) {
      applyMode(payload.mode, { persist: false, notify: false });
    }
  },

  toggleTheme() {
    toggleTheme();
  },

  // Called by the native shell when the OS switches between light and dark.
  // An explicit choice stored in localStorage wins; otherwise follow the OS.
  systemThemeChanged(payload) {
    const data = payload || {};
    state.systemTheme = data.systemTheme === 'dark' ? 'dark' : 'light';
    if (currentThemeMode() === 'system') {
      applyTheme(state.systemTheme, { persist: false });
    }
  },

  useSystemTheme() {
    setThemeMode('system');
  },

  undo() {
    undoDocument();
  },

  redo() {
    redoDocument();
  },

  selectAll() {
    if (isCodeViewKind(state.kind) && dom.codeInput) {
      dom.codeInput.focus();
      dom.codeInput.select();
      return;
    }
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      active.select();
      return;
    }
    if (editor && active && active.closest && active.closest('.CodeMirror')) {
      editor.execCommand('selectAll');
      return;
    }
    document.execCommand('selectAll');
  },

  showShortcuts() {
    openShortcuts();
  },

  showSettings() {
    openSettings();
  },

  newDocumentPrompt() {
    openNewDocumentPicker();
  },

  showWelcome() {
    state.hasDoc = false;
    state.dirty = false;
    state.docPath = null;
    state.draftPath = null;
    state.docName = '';
    state.docProjectRoot = '';
    state.baseHref = state.cwdHref || '';
    state.savedText = '';
    state.companion = null;
    state.binary = null;
    if (editor) {
      editor.setValue('');
      editor.clearHistory();
    }
    if (dom.codeInput) dom.codeInput.value = '';
    if (dom.codeHighlight) dom.codeHighlight.textContent = '';
    if (dom.preview) dom.preview.replaceChildren();
    setDocumentKind('markdown');
    showWelcomeScreen();
    updateDirtyUI();
    updateCompanionUI();
    state.pendingDocLoad = null;
    hideDocumentLoading({ token: documentLoadToken, started: performance.now() - 1000 });
  },

  externalChange(payload) {
    const data = payload || {};
    dom.bannerText.textContent = data.name
      ? `“${data.name}” changed on disk.`
      : 'This file changed on disk.';
    dom.banner.hidden = false;
  },

  toast(payload) {
    const data = payload || {};
    showToast(data.text || '', data.kind || '');
  },

  async sendExport() {
    if (!state.hasDoc) {
      showToast('There is no document to export', 'error');
      return;
    }
    if (isCodeViewKind(state.kind)) {
      showToast('Code files cannot be exported as HTML', 'error');
      return;
    }
    if (state.kind === 'binary') {
      showToast('Binary files cannot be exported as HTML', 'error');
      return;
    }
    if (state.kind === 'html') {
      showToast('HTML pages cannot be exported as HTML', 'error');
      return;
    }
    if (state.kind === 'dot') {
      try {
        const svg = await buildDotStaticSvg(editor.getValue());
        native.send('export-data', {
          html:
            '<div class="dot-view"><div class="dot-graph">' +
            svg +
            '</div></div>',
          title: state.docName || 'Untitled',
          hasMath: false,
          hasCode: false,
          theme: state.theme,
          sourcePath: state.docPath || '',
        });
      } catch (e) {
        showToast('Export failed: ' + e.message, 'error');
      }
      return;
    }
    try {
      await renderPreview(true, { keepScroll: true });
      const codeNodes = Array.from(dom.preview.querySelectorAll('pre > code'))
        .filter((code) => !/language-mermaid/.test(code.className));
      if (codeNodes.length) {
        try {
          await ensureHljs();
          codeNodes.forEach((code) => {
            try { window.hljs.highlightElement(code); } catch (e) {}
          });
        } catch (e) {}
      }
      const clone = dom.preview.cloneNode(true);
      clone.querySelectorAll('mark.mdv-find').forEach((mark) => {
        mark.replaceWith(...Array.from(mark.childNodes));
      });
      clone.querySelectorAll('.copy-btn, .syntax-issues').forEach((element) => element.remove());
      clone.querySelectorAll('[data-source-line]').forEach((element) => {
        element.removeAttribute('data-source-line');
        element.removeAttribute('data-source-end-line');
      });
      if (state.kind === 'todo') {
        clone
          .querySelectorAll('.todo-add, .todo-hint, .todo-tools, .todo-actions, .todo-chip-remove, .todo-chip-add')
          .forEach((element) => element.remove());
        clone.querySelectorAll('textarea.todo-text').forEach((textarea) => {
          const value = document.createElement('div');
          value.className = 'todo-text';
          value.textContent = textarea.value;
          textarea.replaceWith(value);
        });
        clone.querySelectorAll('select.todo-priority').forEach((select) => {
          const badge = document.createElement('span');
          badge.className =
            'todo-priority' + (select.value ? ' pri-' + select.value : '');
          badge.textContent = select.value || '\u2013';
          select.replaceWith(badge);
        });
        clone.querySelectorAll('button.todo-check').forEach((button) => {
          button.disabled = true;
        });
        clone.querySelectorAll('[data-todo-action]').forEach((element) => {
          element.removeAttribute('data-todo-action');
        });
      }
      clone.querySelectorAll('input[type="checkbox"]').forEach((input) => {
        input.disabled = true;
        input.setAttribute('disabled', '');
        input.removeAttribute('data-task-index');
        input.removeAttribute('tabindex');
        input.removeAttribute('title');
      });
      clone.querySelectorAll('.csv-chart').forEach((button) => button.remove());
      clone.querySelectorAll('.csv-table th').forEach((th) => {
        const label = th.querySelector('.csv-sort-label');
        if (label) th.textContent = label.textContent;
        th.classList.remove('selected');
        th.removeAttribute('aria-sort');
      });
      clone.querySelectorAll('.col-selected').forEach((cell) => {
        cell.classList.remove('col-selected');
      });
      native.send('export-data', {
        html: clone.innerHTML,
        title: state.docName || 'Untitled',
        hasMath: !!dom.preview.querySelector('.katex'),
        hasCode: !!dom.preview.querySelector('pre code.hljs'),
        theme: state.theme,
        sourcePath: state.docPath || '',
      });
    } catch (e) {
      showToast('Export failed: ' + e.message, 'error');
    }
  },

  focusEditor() {
    if (isCodeViewKind(state.kind) && dom.codeInput) {
      dom.codeInput.focus();
    } else if (editor) {
      editor.focus();
    }
  },

  _debug() {
    return JSON.stringify({
      hasDoc: state.hasDoc,
      dirty: state.dirty,
      mode: state.mode,
      theme: state.theme,
      renderToken: state.renderToken,
      htmlLength: dom.preview.innerHTML.length,
      mermaid: dom.preview.querySelectorAll('.mermaid svg').length,
      math: dom.preview.querySelectorAll('.katex').length,
      code: dom.preview.querySelectorAll('pre code.hljs').length,
    });
  },
};

function sendZoomState() {
  native.send('zoom', { level: state.zoom });
}

/* ------------------------------------------------------------------ *
 * Keyboard
 * ------------------------------------------------------------------ */
function isTypingTarget(target) {
  if (!target) return false;
  if (target.closest && target.closest('.CodeMirror')) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function setupKeyboard() {
  // Capture the recent-files shortcut before CodeMirror's Ctrl-E line-end binding.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (String(event.key || '').toLowerCase() !== 'e') return;
      event.preventDefault();
      event.stopPropagation();
      openRecentDialog();
    },
    true
  );
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (dom.recentOverlay && !dom.recentOverlay.hidden) {
      const items = Array.from(
        dom.recentDialogList.querySelectorAll('.recent-dialog-item')
      );
      if (items.length) {
        const index = items.indexOf(document.activeElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          const start = index === -1 ? (step > 0 ? -1 : 0) : index;
          items[(start + step + items.length) % items.length].focus();
          return;
        }
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          items[event.key === 'Home' ? 0 : items.length - 1].focus();
          return;
        }
        if (event.key === 'Enter' && index !== -1) {
          event.preventDefault();
          items[index].click();
          return;
        }
      }
    }
    if (!dom.lightbox.hidden) {
      handleViewerKey(event);
      return;
    }
    if (!dom.chartOverlay.hidden) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeCsvChart();
      }
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;

    if (isWindowsPlatform()) {
      if (event.altKey && key === 'F4') {
        event.preventDefault();
        native.send('window', { action: 'close' });
        return;
      }
      if (key === 'F11' && !mod && !event.altKey) {
        event.preventDefault();
        native.send('command', { command: 7 });
        return;
      }
    }

    if (mod && !event.altKey) {
      const lower = key.toLowerCase();
      if (lower === 'z') {
        if (state.mode !== 'preview') {
          const target = event.target;
          const inCodeMirror = !!(
            target &&
            target.closest &&
            target.closest('.CodeMirror')
          );
          if (inCodeMirror || !isTypingTarget(target)) {
            event.preventDefault();
            if (event.shiftKey) redoDocument();
            else undoDocument();
          }
        }
        return;
      }
      if (lower === 'f') {
        const target = findShortcutTarget();
        if (target === 'preview') {
          if (state.kind === 'markdown' && state.hasDoc) {
            event.preventDefault();
            openPreviewSearch();
          }
        } else if (editorSearchAvailable()) {
          event.preventDefault();
          openEditorSearch();
        }
        return;
      }
      if (lower === 's') {
        event.preventDefault();
        if (!event.shiftKey && companionFocused()) {
          saveCompanion(true);
        } else {
          native.send(event.shiftKey ? 'save-as-request' : 'save-request');
        }
        return;
      }
      if (lower === 'o') {
        event.preventDefault();
        native.send(event.shiftKey ? 'open-folder-request' : 'open-request');
        return;
      }
      if (lower === 'n' && event.shiftKey) { event.preventDefault(); native.send('new-window-request'); return; }
      if (lower === 'n') { event.preventDefault(); openNewDocumentPicker(); return; }
      if (lower === 't') { event.preventDefault(); native.send('new-tab-request', { text: currentText() }); return; }
      if (lower === 'r') { event.preventDefault(); native.send('reload-request'); return; }
      if (key === ',') { event.preventDefault(); openSettings(); return; }
      if (lower === 'w' || lower === 'q') {
        event.preventDefault();
        native.send(lower === 'q' ? 'quit-request' : 'close-request');
        return;
      }
      if (key === '1') { event.preventDefault(); applyMode('edit', { focus: true }); return; }
      if (key === '2') { event.preventDefault(); applyMode('split', { focus: true }); return; }
      if (key === '3') { event.preventDefault(); applyMode('preview', { focus: true }); return; }
      if (key === '=' || key === '+') { event.preventDefault(); setZoom(state.zoom + 0.1); return; }
      if (key === '-') { event.preventDefault(); setZoom(state.zoom - 0.1); return; }
      if (key === '0') { event.preventDefault(); setZoom(1); return; }
      if (event.shiftKey && lower === 'd') { event.preventDefault(); toggleTheme(); return; }
    }

    if (key === 'Escape') {
      if (dom.byteEditor && !dom.byteEditor.hidden) {
        event.preventDefault();
        closeByteEditor();
        return;
      }
      if (state.editorSearch && state.editorSearch.open) {
        event.preventDefault();
        closeEditorSearch();
        return;
      }
      if (state.previewSearch && state.previewSearch.open) {
        event.preventDefault();
        closePreviewSearch();
        return;
      }
      if (dom.dotLayoutPanel && (!dom.dotLayoutPanel.hidden || !dom.dotSearchPanel.hidden)) {
        event.preventDefault();
        closeDotPanels();
        return;
      }
      if (dom.footnoteOverlay && !dom.footnoteOverlay.hidden) {
        event.preventDefault();
        closeFootnoteEditor();
        return;
      }
      if (document.getElementById('footnote-popup')) {
        event.preventDefault();
        closeFootnotePopup();
        return;
      }
      if (dom.newDocOverlay && !dom.newDocOverlay.hidden) {
        event.preventDefault();
        closeNewDocumentPicker();
        return;
      }
      if (dom.recentOverlay && !dom.recentOverlay.hidden) {
        event.preventDefault();
        closeRecentDialog();
        return;
      }
      if (!dom.csvPanel.hidden) {
        event.preventDefault();
        closeCsvPanel();
        return;
      }
      if (dom.settings && !dom.settings.hidden) {
        event.preventDefault();
        closeSettings();
        return;
      }
      if (!dom.shortcuts.hidden) {
        event.preventDefault();
        closeOverlays();
      }
      return;
    }

    if (key === '?' && !mod && !isTypingTarget(event.target)) {
      event.preventDefault();
      openShortcuts();
    }
  });
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
function cacheDom() {
  dom.base = document.getElementById('base');
  dom.welcome = document.getElementById('welcome');
  dom.newWelcome = document.getElementById('new-welcome');
  dom.openWelcome = document.getElementById('open-welcome');
  dom.footnotesBtn = document.getElementById('footnotes-btn');
  dom.footnotesCount = document.getElementById('footnotes-count');
  dom.footnotesPanel = document.getElementById('footnotes-panel');
  dom.footnotesCountLabel = document.getElementById('footnotes-count-label');
  dom.footnotesClose = document.getElementById('footnotes-close');
  dom.footnotesAdd = document.getElementById('footnotes-add');
  dom.footnotesImport = document.getElementById('footnotes-import');
  dom.footnotesExport = document.getElementById('footnotes-export');
  dom.footnotesList = document.getElementById('footnotes-list');
  dom.codeNavBtn = document.getElementById('code-nav-btn');
  dom.codePanel = document.getElementById('code-panel');
  dom.codePanelCount = document.getElementById('code-panel-count');
  dom.codePanelClose = document.getElementById('code-panel-close');
  dom.codePanelTabOutline = document.getElementById('code-panel-tab-outline');
  dom.codePanelTabImports = document.getElementById('code-panel-tab-imports');
  dom.codePanelFilter = document.getElementById('code-panel-filter');
  dom.codePanelList = document.getElementById('code-panel-list');
  dom.footnoteOverlay = document.getElementById('footnote-overlay');
  dom.textContextMenu = document.getElementById('text-context-menu');
  dom.footnoteTitle = document.getElementById('footnote-title');
  dom.footnoteQuoteInput = document.getElementById('footnote-quote-input');
  dom.footnoteTextInput = document.getElementById('footnote-text-input');
  dom.footnoteRecord = document.getElementById('footnote-record');
  dom.footnoteRecordTime = document.getElementById('footnote-record-time');
  dom.footnoteRecordWaveform = document.getElementById('footnote-record-waveform');
  dom.footnoteAudioList = document.getElementById('footnote-audio-list');
  dom.footnoteDelete = document.getElementById('footnote-delete');
  dom.footnoteCancel = document.getElementById('footnote-cancel');
  dom.footnoteSave = document.getElementById('footnote-save');
  dom.recentsBlock = document.getElementById('recents-block');
  dom.recentList = document.getElementById('recent-list');
  dom.banner = document.getElementById('banner');
  dom.bannerText = document.getElementById('banner-text');
  dom.bannerReload = document.getElementById('banner-reload');
  dom.bannerDismiss = document.getElementById('banner-dismiss');
  dom.split = document.getElementById('split');
  dom.editorPane = document.getElementById('editor-pane');
  dom.editor = document.getElementById('editor');
  dom.divider = document.getElementById('divider');
  dom.previewPane = document.getElementById('preview-pane');
  dom.preview = document.getElementById('preview');
  dom.binaryEditor = document.getElementById('binary-editor');
  dom.companionPane = document.getElementById('companion-pane');
  dom.runScriptsBtn = document.getElementById('run-scripts-btn');
  dom.companionEditor = document.getElementById('companion-editor');
  dom.companionTitle = document.getElementById('companion-title');
  dom.companionDirty = document.getElementById('companion-dirty');
  dom.companionNote = document.getElementById('companion-note');
  dom.companionBtn = document.getElementById('companion-btn');
  dom.companionOpen = document.getElementById('companion-open');
  dom.companionSave = document.getElementById('companion-save');
  dom.companionClose = document.getElementById('companion-close');
  dom.previewSearch = document.getElementById('preview-search');
  dom.previewSearchInput = document.getElementById('preview-search-input');
  dom.previewSearchCount = document.getElementById('preview-search-count');
  dom.previewSearchPrev = document.getElementById('preview-search-prev');
  dom.previewSearchNext = document.getElementById('preview-search-next');
  dom.previewSearchClose = document.getElementById('preview-search-close');
  dom.editorSearch = document.getElementById('editor-search');
  dom.editorSearchInput = document.getElementById('editor-search-input');
  dom.editorSearchCount = document.getElementById('editor-search-count');
  dom.editorSearchRegex = document.getElementById('editor-search-regex');
  dom.editorSearchPrev = document.getElementById('editor-search-prev');
  dom.editorSearchNext = document.getElementById('editor-search-next');
  dom.editorSearchClose = document.getElementById('editor-search-close');
  dom.statusPos = document.getElementById('status-pos');
  dom.statusDocName = document.getElementById('status-doc-name');
  dom.statusDirty = document.getElementById('status-dirty');
  dom.statusStats = document.getElementById('status-stats');
  dom.statusRead = document.getElementById('status-read');
  dom.docTypeWrap = document.getElementById('doc-type-wrap');
  dom.docTypeMenu = document.getElementById('doc-type-menu');
  dom.codeLanguage = document.getElementById('code-language');
  dom.codeLanguageWrap = document.getElementById('code-language-wrap');
  dom.codeLanguageLabel = document.getElementById('code-language-label');
  dom.codeLanguageMenu = document.getElementById('code-language-menu');
  dom.jqBtn = document.getElementById('jq-btn');
  dom.jqPanel = document.getElementById('jq-panel');
  dom.jqFilter = document.getElementById('jq-filter');
  dom.jqRun = document.getElementById('jq-run');
  dom.jqClose = document.getElementById('jq-close');
  dom.jqCopy = document.getElementById('jq-copy');
  dom.jqOutput = document.getElementById('jq-output');
  dom.jqHint = document.getElementById('jq-hint');
  dom.codeEncoding = document.getElementById('code-encoding');
  dom.codeEncodingWrap = document.getElementById('code-encoding-wrap');
  dom.codeEncodingLabel = document.getElementById('code-encoding-label');
  dom.codeEncodingMenu = document.getElementById('code-encoding-menu');
  dom.codeWrap = document.getElementById('code-wrap');
  dom.codeWhitespace = document.getElementById('code-whitespace');
  dom.codeSep = document.getElementById('code-sep');
  dom.codeEditor = document.getElementById('code-editor');
  dom.codeScroll = document.getElementById('code-scroll');
  dom.codeInput = document.getElementById('code-input');
  dom.codeHighlight = document.getElementById('code-highlight');
  dom.codeHighlightCode = document.getElementById('code-highlight-code');
  dom.codeGutter = document.getElementById('code-gutter');
  dom.codeGutterInner = document.getElementById('code-gutter-inner');
  dom.projectSidebar = document.getElementById('project-sidebar');
  dom.projectTitle = document.getElementById('project-title');
  dom.projectTree = document.getElementById('project-tree');
  dom.projectTabs = document.getElementById('project-tabs');
  dom.projectCollapse = document.getElementById('project-collapse');
  dom.projectExpand = document.getElementById('project-expand');
  dom.projectRefresh = document.getElementById('project-refresh');
  dom.workspaceNewFile = document.getElementById('workspace-new-file');
  dom.workspaceOpenFile = document.getElementById('workspace-open-file');
  dom.workspaceOpenFolder = document.getElementById('workspace-open-folder');
  dom.workspaceSaveFile = document.getElementById('workspace-save-file');
  dom.sidebarResize = document.getElementById('sidebar-resize');
  dom.workspaceFilesSection = document.getElementById('workspace-files-section');
  dom.workspaceFiles = document.getElementById('workspace-files');
  dom.workspaceFoldersSection = document.getElementById('workspace-folders-section');
  dom.workspaceRoots = document.getElementById('workspace-roots');
  dom.workspaceEmpty = document.getElementById('workspace-empty');
  dom.appMain = document.getElementById('app-main');
  dom.breadcrumbs = document.getElementById('breadcrumbs');
  dom.breadcrumbMenu = document.getElementById('breadcrumb-menu');
  dom.openFolder = document.getElementById('open-folder');
  dom.toastHost = document.getElementById('toast-host');
  dom.docLoading = document.getElementById('doc-loading');
  dom.lightbox = document.getElementById('lightbox');
  dom.viewerStage = document.getElementById('viewer-stage');
  dom.viewerContent = document.getElementById('viewer-content');
  dom.viewerZoomIn = document.getElementById('viewer-zoom-in');
  dom.viewerZoomOut = document.getElementById('viewer-zoom-out');
  dom.viewerZoomLabel = document.getElementById('viewer-zoom-label');
  dom.viewerFit = document.getElementById('viewer-fit');
  dom.viewerClose = document.getElementById('viewer-close');
  dom.shortcuts = document.getElementById('shortcuts');
  dom.settings = document.getElementById('settings');
  dom.languageSelect = document.getElementById('setting-language');
  dom.autosaveToggle = document.getElementById('setting-autosave');
  dom.editorFontFamily = document.getElementById('setting-font-family');
  dom.editorFontSize = document.getElementById('setting-font-size');
  dom.previewFontFamily = document.getElementById('setting-preview-font-family');
  dom.previewFontSize = document.getElementById('setting-preview-font-size');
  dom.binaryBufferInput = document.getElementById('setting-binary-buffer');
  dom.binaryControls = document.getElementById('binary-controls');
  dom.binaryOffsetInput = document.getElementById('binary-offset');
  dom.binaryJump = document.getElementById('binary-jump');
  dom.binaryPrevLine = document.getElementById('binary-prev-line');
  dom.binaryNextLine = document.getElementById('binary-next-line');
  dom.binaryAsText = document.getElementById('binary-as-text');
  dom.byteEditor = document.getElementById('byte-editor');
  dom.byteEditorTitle = document.getElementById('byte-editor-title');
  dom.byteEditorCurrent = document.getElementById('byte-editor-current');
  dom.byteEditorLabel = document.getElementById('byte-editor-label');
  dom.byteEditorInput = document.getElementById('byte-editor-input');
  dom.byteEditorHint = document.getElementById('byte-editor-hint');
  dom.byteEditorApply = document.getElementById('byte-editor-apply');
  dom.byteEditorCancel = document.getElementById('byte-editor-cancel');
  dom.byteEditorClose = document.getElementById('byte-editor-close');
  dom.newDocOverlay = document.getElementById('new-doc-overlay');
  dom.recentOverlay = document.getElementById('recent-overlay');
  dom.recentDialogList = document.getElementById('recent-dialog-list');
  dom.recentEmpty = document.getElementById('recent-empty');
  dom.dotLayoutBtn = document.getElementById('dot-layout-btn');
  dom.dotSearchBtn = document.getElementById('dot-search-btn');
  dom.dotZoomOut = document.getElementById('dot-zoom-out-btn');
  dom.dotZoomIn = document.getElementById('dot-zoom-in-btn');
  dom.dotFit = document.getElementById('dot-fit-btn');
  dom.dotLayoutPanel = document.getElementById('dot-layout-panel');
  dom.dotSearchPanel = document.getElementById('dot-search-panel');
  dom.dotSearchInput = document.getElementById('dot-search-input');
  dom.dotSearchResults = document.getElementById('dot-search-results');
  dom.csvSettingsBtn = document.getElementById('csv-settings-btn');
  dom.csvFilterBtn = document.getElementById('csv-filter-btn');
  dom.csvFilterLabel = document.getElementById('csv-filter-label');
  dom.csvPanel = document.getElementById('csv-panel');
  dom.csvPanelClose = document.getElementById('csv-panel-close');
  dom.csvDelimiter = document.getElementById('csv-delimiter');
  dom.csvCustomField = document.getElementById('csv-custom-field');
  dom.csvCustom = document.getElementById('csv-custom');
  dom.csvQuote = document.getElementById('csv-quote');
  dom.csvHeader = document.getElementById('csv-header');
  dom.csvTrim = document.getElementById('csv-trim');
  dom.csvSkip = document.getElementById('csv-skip');
  dom.csvRowNumbers = document.getElementById('csv-row-numbers');
  dom.csvWrap = document.getElementById('csv-wrap');
  dom.csvDetected = document.getElementById('csv-detected');
  dom.csvReset = document.getElementById('csv-reset');
  dom.csvChartBtn = document.getElementById('csv-chart-btn');
  dom.csvChartLabel = document.getElementById('csv-chart-label');
  dom.chartOverlay = document.getElementById('chart-overlay');
  dom.chartTitle = document.getElementById('chart-title');
  dom.chartSubtitle = document.getElementById('chart-subtitle');
  dom.chartControls = document.getElementById('chart-controls');
  dom.chartX = document.getElementById('chart-x');
  dom.chartSeriesInfo = document.getElementById('chart-series-info');
  dom.chartBody = document.getElementById('chart-body');
  dom.chartLegend = document.getElementById('chart-legend');
  dom.chartNote = document.getElementById('chart-note');
  dom.chartClose = document.getElementById('chart-close');
}

function handleViewportResize() {
  if (editor) editor.refresh();
  setSplit(state.split, false);
  if (!dom.lightbox.hidden) fitViewer();
  if (state.mode === 'split' && state.kind === 'markdown') syncFromEditor(true);
}

function boot() {
  cacheDom();
  state.csvSettings = loadCsvSettings();
  state.todoSettings = loadTodoSettings();

  state.theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  state.mode = stored(STORE.mode, 'split');
  if (!['edit', 'split', 'preview'].includes(state.mode)) state.mode = 'split';
  state.split = parseFloat(stored(STORE.split, '50')) || 50;
  state.zoom = parseFloat(stored(STORE.zoom, '1')) || 1;
  state.autosave = stored(STORE.autosave, '1') !== '0';
  state.codeWrap = stored(STORE.codeWrap, '0') === '1';
  state.codeWhitespace = stored(STORE.codeWhitespace, '0') === '1';
  state.projectOpen = stored(STORE.projectSidebar, '1') !== '0';
  state.editorFontFamily = sanitizeFontFamily(stored(STORE.editorFontFamily, ''));
  state.editorFontSize = clampFontSize(stored(STORE.editorFontSize, '14'), 14);
  state.previewFontFamily = sanitizeFontFamily(stored(STORE.previewFontFamily, ''));
  state.previewFontSize = clampFontSize(stored(STORE.previewFontSize, '16'), 16);
  state.binaryBufferMB = clampBinaryBufferMB(stored(STORE.binaryBuffer, '200'), 200);
  native.send('binary-options', { bufferMB: state.binaryBufferMB });
  state.jqFilter = stored(STORE.jqFilter, '.') || '.';

  createEditor();
  setupDivider();
  setupOverlays();
  setupKeyboard();
  setupPreviewSearch();
  setupEditorSearch();
  setupChrome();
  setupCsvSettings();
  setupCodeControls();
  setupCodeNavPanel();
  setupDocTypeControl();
  setupFootnotes();
  setupTextContextMenu();
  setupCompanion();
  setupBinaryControls();
  setupImageControls();
  setupByteEditor();
  setupJqTools();
  setupFontSettings();
  setupProjectSidebar();
  setupProjectTabs();
  setupBreadcrumbs();
  setupCsvChart();
  setupCsvFilters();
  setupDotControls();
  syncDotControls();
  applyFontSettings();
  syncLanguageControl();

  setSplit(state.split, false);
  applyMode(state.mode, { persist: false, notify: false });
  updateStats();
  updateCursor();
  updateDirtyUI();
  renderFootnotesPanel();

  if (dom.newWelcome) {
    dom.newWelcome.addEventListener('click', () => {
      native.send('new-request', { kind: 'markdown' });
    });
  }
  dom.openWelcome.addEventListener('click', () => native.send('open-request'));
  if (dom.openFolder) {
    dom.openFolder.addEventListener('click', () => native.send('open-folder-request'));
  }

  dom.bannerReload.addEventListener('click', () => {
    native.send('reload-request');
  });
  dom.bannerDismiss.addEventListener('click', () => { dom.banner.hidden = true; });

  dom.previewPane.addEventListener('scroll', syncFromPreview, { passive: true });
  window.addEventListener('storage', (event) => {
    if (event.key !== STORE.autosave) return;
    state.autosave = event.newValue !== '0';
    syncAutosaveControl();
    if (state.autosave) scheduleAutosave();
    else cancelAutosave();
  });
  window.addEventListener('resize', () => {
    if (state.sidebarAnimating) {
      state.pendingResizeRefresh = true;
      return;
    }
    handleViewportResize();
  });

  // The native shell sends the initial mode/state in init(); do not publish
  // boot-time defaults before that or they can overwrite restored tab modes.

  // If the native shell never calls init (for example a broken bridge), do not
  // leave the window permanently blank. Normal startup clears this timer when
  // init arrives with a document tab.
  bootRevealTimer = setTimeout(() => {
    bootRevealTimer = null;
    if (!state.hasDoc) showWelcomeScreen();
  }, 2500);

  // Expose a couple of handles for smoke tests.
  window.__mdview = {
    state,
    viewer,
    editor,
    get companionEditor() { return companionEditor; },
    dom,
    renderPreview,
    applyTheme,
    applyMode,
    openViewer,
    codeNavLanguageForCurrent,
    codeNavGoToDefinitionAtCaret,
    codeNavGoToDefinitionFromWord,
    codeNavRefresh,
    codeNavJumpToLocation,
    codeNavWordAtText,
    openPreviewSearch,
    openEditorSearch,
    closePreviewSearch,
    closeEditorSearch,
    closeOverlays,
    fitViewer,
    zoomViewer,
    setViewerScale,
    buildTaskMap,
    parseTodoTask,
    serializeTodoTask,
    parseTodoSource,
    parseFootnotesMarkdown,
    buildFootnotesMarkdown,
    chooseFootnoteDocument,
    extractFootnoteKeywords,
    loadFootnotesForCurrentDocument,
    applyFootnoteMarkers,
    openNewFootnoteEditor,
    get dotNetwork() { return dotNetwork; },
    get dotCurrent() { return dotCurrent; },
  };
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

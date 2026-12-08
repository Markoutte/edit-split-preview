/* Markdown Viewer — renderer / editor frontend.
 * Runs inside WebKitGTK. Python owns files, dialogs and the native window.
 */
'use strict';

/* ------------------------------------------------------------------ *
 * Native bridge
 * ------------------------------------------------------------------ */
const native = {
  send(type, data) {
    const handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.bridge) {
      handlers.bridge.postMessage(Object.assign({ type }, data || {}));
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
  mode: 'mdview.mode',
  split: 'mdview.split',
  zoom: 'mdview.zoom',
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
  docPath: null,
  docName: 'Untitled',
  baseHref: '',
  cwdHref: '',
  savedText: '',
  pendingSave: null,
  rev: 0,
  renderToken: 0,
  taskMap: [],
  taskFocus: null,
  mermaidTheme: null,
  resetScroll: true,
  pendingPreviewScroll: null,
};

let editor = null;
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
  if (!window.DOMPurify) await loadScript(ASSET_BASE + 'vendor/purify.min.js');
}

let katexStylePromise = null;
async function ensureKatex() {
  if (!window.katex) {
    katexStylePromise = katexStylePromise || loadStyle(ASSET_BASE + 'vendor/katex/katex.min.css');
    await katexStylePromise;
    await loadScript(ASSET_BASE + 'vendor/katex/katex.min.js');
  }
}

let hljsThemeLink = null;
async function ensureHljs() {
  if (!window.hljs) await loadScript(ASSET_BASE + 'vendor/hljs/highlight.min.js');
  if (!hljsThemeLink) {
    hljsThemeLink = document.createElement('link');
    hljsThemeLink.rel = 'stylesheet';
    document.head.appendChild(hljsThemeLink);
  }
  const want = ASSET_BASE + 'vendor/hljs/' + (state.theme === 'dark' ? 'github-dark' : 'github') + '.min.css';
  if (hljsThemeLink.getAttribute('href') !== want) hljsThemeLink.setAttribute('href', want);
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
 * Preview rendering
 * ------------------------------------------------------------------ */
const SANITIZE_CONFIG = {
  ADD_TAGS: ['input'],
  ADD_ATTR: ['target', 'rel', 'align', 'checked', 'disabled', 'type', 'data-math-index'],
  FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'script'],
  FORBID_ATTR: ['style'],
  ALLOW_DATA_ATTR: true,
};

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
  title.className = 'mermaid-error-title';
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
    btn.className = 'copy-btn';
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
    })
    .catch(() => {});
}

let renderTimer = null;
function scheduleRender(immediate) {
  if (!state.hasDoc) return;
  if (state.mode === 'edit') return;
  clearTimeout(renderTimer);
  const delay = immediate ? 0 : 110;
  renderTimer = setTimeout(() => {
    renderPreview(false);
  }, delay);
}

async function renderPreview(force, options) {
  if (!state.hasDoc) return;
  if (state.mode === 'edit' && !force) return;

  const token = ++state.renderToken;
  const opts = options || {};
  const source = editor.getValue();

  let math;
  try {
    await ensureMarkdownLibs();
  } catch (e) {
    showToast('Markdown renderer could not be loaded', 'error');
    return;
  }
  if (token !== state.renderToken) return;

  const taskSource = taskSourceForEditor(source);
  state.taskMap = buildTaskMap(taskSource.source, taskSource.offset);
  const extracted = extractMath(taskSource.source);
  math = extracted.chunks;

  let html;
  try {
    html = window.marked.parse(extracted.text);
  } catch (e) {
    html = '<p class="math-error">Could not parse this document: ' + escapeHtml(e.message) + '</p>';
  }
  html = window.DOMPurify.sanitize(html, SANITIZE_CONFIG);

  if (token !== state.renderToken) return;

  const previousTop = dom.previewPane.scrollTop;
  dom.preview.innerHTML = html;
  enhancePreview();

  if (state.resetScroll) {
    dom.previewPane.scrollTop = 0;
    state.resetScroll = false;
    state.pendingPreviewScroll = null;
  } else if (state.pendingPreviewScroll != null) {
    dom.previewPane.scrollTop = state.pendingPreviewScroll;
    state.pendingPreviewScroll = null;
  } else {
    dom.previewPane.scrollTop = previousTop;
  }

  await Promise.all([
    renderMath(math, token),
    renderMermaidBlocks(token),
  ]);
  if (token !== state.renderToken) return;

  decorateCodeBlocks();
  highlightCode(token);
}

/* ------------------------------------------------------------------ *
 * Stats / dirty state
 * ------------------------------------------------------------------ */
let statsTimer = null;
function updateStats() {
  if (!editor) return;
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

function updateCursor() {
  if (!editor || !dom.statusPos) return;
  const c = editor.getCursor();
  dom.statusPos.textContent = `Ln ${c.line + 1}, Col ${c.ch + 1}`;
}

function updateDirtyUI() {
  const dirty = !!(state.hasDoc && state.dirty);
  dom.statusDirty.hidden = !dirty;
}

let dirtyTimer = null;
function scheduleDirtyCheck() {
  clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(() => {
    if (!state.hasDoc) return;
    const dirty = editor.getValue() !== state.savedText;
    if (dirty !== state.dirty) {
      state.dirty = dirty;
      updateDirtyUI();
    }
    native.send('changed', {
      dirty: state.dirty,
      words: dom.statusStats ? dom.statusStats.textContent : '',
    });
  }, 140);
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

function createEditor() {
  editor = CodeMirror(dom.editor, {
    value: '',
    mode: { name: 'markdown', highlightFormatting: true },
    theme: 'mdtool',
    lineWrapping: true,
    lineNumbers: false,
    indentUnit: 2,
    tabSize: 4,
    indentWithTabs: false,
    smartIndent: true,
    autoCloseBrackets: true,
    matchBrackets: true,
    styleActiveLine: { nonEmpty: true },
    scrollbarStyle: 'native',
    extraKeys: {
      Enter: handleEnter,
      Tab: (cm) => cm.execCommand('indentMore'),
      'Shift-Tab': (cm) => cm.execCommand('indentLess'),
      'Ctrl-B': (cm) => wrapSelection(cm, '**'),
      'Ctrl-I': (cm) => wrapSelection(cm, '*'),
      'Ctrl-K': (cm) => insertLink(cm),
      'Cmd-B': (cm) => wrapSelection(cm, '**'),
      'Cmd-I': (cm) => wrapSelection(cm, '*'),
      'Cmd-K': (cm) => insertLink(cm),
    },
  });

  editor.on('change', () => {
    state.rev++;
    scheduleDirtyCheck();
    clearTimeout(statsTimer);
    statsTimer = setTimeout(updateStats, 120);
    scheduleRender(false);
  });
  editor.on('cursorActivity', updateCursor);
  editor.on('scroll', syncFromEditor);
  editor.setCursor({ line: 0, ch: 0 });
}

/* ------------------------------------------------------------------ *
 * Split view / scrolling
 * ------------------------------------------------------------------ */
let syncingUntil = 0;


function syncFromEditor() {
  if (!editor || state.mode !== 'split') return;
  if (Date.now() < syncingUntil) return;
  const info = editor.getScrollInfo();
  const max = info.height - info.clientHeight;
  if (max <= 0) return;
  const ratio = info.top / max;
  const pMax = dom.previewPane.scrollHeight - dom.previewPane.clientHeight;
  if (pMax <= 0) return;
  syncingUntil = Date.now() + 100;
  dom.previewPane.scrollTop = ratio * pMax;
}

function syncFromPreview() {
  if (!editor || state.mode !== 'split') return;
  if (Date.now() < syncingUntil) return;
  const pMax = dom.previewPane.scrollHeight - dom.previewPane.clientHeight;
  if (pMax <= 0) return;
  const ratio = dom.previewPane.scrollTop / pMax;
  const info = editor.getScrollInfo();
  const max = info.height - info.clientHeight;
  if (max <= 0) return;
  syncingUntil = Date.now() + 100;
  editor.scrollTo(null, ratio * max);
}

function setSplit(pct, persist) {
  const clamped = Math.min(78, Math.max(22, pct));
  state.split = Math.round(clamped * 10) / 10;
  dom.split.style.setProperty('--split', state.split + '%');
  if (persist) {
    store(STORE.split, state.split);
    if (editor) editor.refresh();
  }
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
  const options = opts || {};
  if (!['edit', 'split', 'preview'].includes(mode)) mode = 'split';
  state.mode = mode;
  document.body.classList.remove('mode-edit', 'mode-split', 'mode-preview');
  document.body.classList.add('mode-' + mode);

  if (options.persist !== false) store(STORE.mode, mode);

  window.requestAnimationFrame(() => {
    if (editor) editor.refresh();
    if (options.focus) {
      if (mode === 'preview') dom.previewPane.focus();
      else if (editor) editor.focus();
    }
  });

  if (state.hasDoc && mode !== 'edit') {
    scheduleRender(true);
    updateStats();
  }
  if (options.notify !== false) sendUiState();
}

function applyTheme(theme, opts) {
  const options = opts || {};
  if (theme !== 'light' && theme !== 'dark') theme = 'light';
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  if (options.persist !== false) store(STORE.theme, theme);

  if (hljsThemeLink) {
    hljsThemeLink.setAttribute(
      'href',
      ASSET_BASE + 'vendor/hljs/' + (theme === 'dark' ? 'github-dark' : 'github') + '.min.css'
    );
  }
  // Mermaid diagrams bake in their colours, so re-render them.
  if (state.hasDoc && state.mode !== 'edit') scheduleRender(true);

  if (options.notify !== false) sendUiState();
}

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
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
  const anchor = event.target.closest('a');
  if (anchor) {
    const href = anchor.getAttribute('href') || '';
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
      if (/\.(md|markdown|mdown|mkd|mdx|txt)$/i.test(path)) {
        native.send('open-path', { uri: url.href });
      } else {
        native.send('open-external', { uri: url.href });
      }
    }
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

function openShortcuts() {
  if (!dom.lightbox.hidden) closeOverlays();
  dom.shortcuts.hidden = false;
}

function closeOverlays() {
  const hadViewer = !dom.lightbox.hidden;
  dom.shortcuts.hidden = true;
  dom.lightbox.hidden = true;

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
  dom.shortcuts.addEventListener('click', (event) => {
    if (event.target === dom.shortcuts) closeOverlays();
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

/* ------------------------------------------------------------------ *
 * Document lifecycle (called from Python)
 * ------------------------------------------------------------------ */
window.mdtool = {
  init(payload) {
    const data = payload || {};
    state.systemTheme = data.systemTheme === 'dark' ? 'dark' : 'light';
    state.cwdHref = data.cwdHref || '';
    if (!state.baseHref) dom.base.href = state.cwdHref;

    const savedTheme = stored(STORE.theme, null);
    if (savedTheme !== 'light' && savedTheme !== 'dark') {
      applyTheme(state.systemTheme, { persist: false, notify: false });
    }

    renderRecents(data.recents || []);
    sendUiState();
    sendZoomState();
    if (dom.openWelcome) {
      setTimeout(() => { if (!state.hasDoc) dom.openWelcome.focus(); }, 30);
    }
  },

  loadDocument(doc) {
    const data = doc || {};
    if (!dom.lightbox.hidden) closeOverlays();
    const preserve = data.preserve === true;
    const oldCursor = editor ? editor.getCursor() : null;
    const oldScroll = editor ? editor.getScrollInfo().top : 0;
    const oldPreviewTop = dom.previewPane.scrollTop;

    state.hasDoc = true;
    state.taskFocus = null;
    state.docPath = data.path || null;
    state.docName = data.name || 'Untitled';
    state.baseHref = data.baseHref || state.cwdHref || '';
    dom.base.href = state.baseHref;

    document.body.classList.remove('empty');
    dom.welcome.hidden = true;
    dom.banner.hidden = true;

    const content = data.content == null ? '' : data.content;
    editor.setValue(content);
    editor.clearHistory();
    state.savedText = content;
    state.pendingSave = null;
    state.dirty = false;
    state.rev++;
    updateDirtyUI();
    updateStats();

    if (preserve) {
      if (oldCursor) editor.setCursor(oldCursor);
      state.pendingPreviewScroll = oldPreviewTop;
      window.requestAnimationFrame(() => {
        if (oldScroll) editor.scrollTo(null, oldScroll);
        editor.refresh();
      });
    } else {
      state.resetScroll = true;
      state.pendingPreviewScroll = null;
      editor.setCursor({ line: 0, ch: 0 });
      editor.scrollTo(0, 0);
      dom.previewPane.scrollTop = 0;
    }

    updateCursor();
    if (state.mode !== 'edit') scheduleRender(true);

    sendUiState();
    native.send('changed', { dirty: false });

    window.requestAnimationFrame(() => {
      editor.refresh();
      if (state.mode === 'edit') editor.focus();
      else if (state.mode === 'preview') dom.previewPane.focus();
      else editor.focus();
    });
  },

  markSaved(payload) {
    const data = payload || {};
    if (state.pendingSave && state.pendingSave.rev === data.rev) {
      state.savedText = state.pendingSave.text;
    } else {
      state.savedText = editor.getValue();
    }
    state.pendingSave = null;

    if (data.path) {
      state.docPath = data.path;
      state.docName = data.name || state.docName;
      if (data.baseHref) {
        state.baseHref = data.baseHref;
        dom.base.href = data.baseHref;
      }
    }

    state.dirty = editor.getValue() !== state.savedText;
    updateDirtyUI();
    dom.banner.hidden = true;
    native.send('changed', { dirty: state.dirty });
  },

  getContent(forSave) {
    const text = editor.getValue();
    if (forSave === true) state.pendingSave = { text, rev: state.rev };
    return JSON.stringify({ text, rev: state.rev });
  },

  setViewMode(payload) {
    if (payload && payload.mode) applyMode(payload.mode, { notify: false });
  },

  toggleTheme() {
    toggleTheme();
  },

  showShortcuts() {
    openShortcuts();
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
      clone.querySelectorAll('.copy-btn').forEach((button) => button.remove());
      clone.querySelectorAll('input[type="checkbox"]').forEach((input) => {
        input.disabled = true;
        input.setAttribute('disabled', '');
        input.removeAttribute('data-task-index');
        input.removeAttribute('tabindex');
        input.removeAttribute('title');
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
    if (editor) editor.focus();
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
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (!dom.lightbox.hidden) {
      handleViewerKey(event);
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;

    if (mod && !event.altKey) {
      const lower = key.toLowerCase();
      if (lower === 's') {
        event.preventDefault();
        native.send(event.shiftKey ? 'save-as-request' : 'save-request');
        return;
      }
      if (lower === 'o') { event.preventDefault(); native.send('open-request'); return; }
      if (lower === 'n') { event.preventDefault(); native.send('new-request'); return; }
      if (lower === 'r') { event.preventDefault(); native.send('reload-request'); return; }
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
  dom.openWelcome = document.getElementById('open-welcome');
  dom.recentsBlock = document.getElementById('recents-block');
  dom.recentList = document.getElementById('recent-list');
  dom.banner = document.getElementById('banner');
  dom.bannerText = document.getElementById('banner-text');
  dom.bannerReload = document.getElementById('banner-reload');
  dom.bannerDismiss = document.getElementById('banner-dismiss');
  dom.split = document.getElementById('split');
  dom.editor = document.getElementById('editor');
  dom.divider = document.getElementById('divider');
  dom.previewPane = document.getElementById('preview-pane');
  dom.preview = document.getElementById('preview');
  dom.statusPos = document.getElementById('status-pos');
  dom.statusDirty = document.getElementById('status-dirty');
  dom.statusStats = document.getElementById('status-stats');
  dom.statusRead = document.getElementById('status-read');
  dom.toastHost = document.getElementById('toast-host');
  dom.lightbox = document.getElementById('lightbox');
  dom.viewerStage = document.getElementById('viewer-stage');
  dom.viewerContent = document.getElementById('viewer-content');
  dom.viewerZoomIn = document.getElementById('viewer-zoom-in');
  dom.viewerZoomOut = document.getElementById('viewer-zoom-out');
  dom.viewerZoomLabel = document.getElementById('viewer-zoom-label');
  dom.viewerFit = document.getElementById('viewer-fit');
  dom.viewerClose = document.getElementById('viewer-close');
  dom.shortcuts = document.getElementById('shortcuts');
}

function boot() {
  cacheDom();

  state.theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  state.mode = stored(STORE.mode, 'split');
  if (!['edit', 'split', 'preview'].includes(state.mode)) state.mode = 'split';
  state.split = parseFloat(stored(STORE.split, '50')) || 50;
  state.zoom = parseFloat(stored(STORE.zoom, '1')) || 1;

  createEditor();
  setupDivider();
  setupOverlays();
  setupKeyboard();

  setSplit(state.split, false);
  applyMode(state.mode, { persist: false, notify: false });
  updateStats();
  updateCursor();
  updateDirtyUI();

  dom.openWelcome.addEventListener('click', () => native.send('open-request'));

  dom.bannerReload.addEventListener('click', () => {
    native.send('reload-request');
  });
  dom.bannerDismiss.addEventListener('click', () => { dom.banner.hidden = true; });

  dom.previewPane.addEventListener('scroll', syncFromPreview, { passive: true });
  window.addEventListener('resize', () => {
    if (editor) editor.refresh();
    setSplit(state.split, false);
    if (!dom.lightbox.hidden) fitViewer();
  });

  sendUiState();
  sendZoomState();

  // Expose a couple of handles for smoke tests.
  window.__mdview = {
    state,
    viewer,
    editor,
    dom,
    renderPreview,
    applyTheme,
    applyMode,
    openViewer,
    closeOverlays,
    fitViewer,
    zoomViewer,
    setViewerScale,
    buildTaskMap,
  };
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

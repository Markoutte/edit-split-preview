// ESP Quick Look preview renderer.
//
// Kept deliberately self-contained: the host application's app.js expects the
// full editor window and its native bridge, neither of which exists inside a
// Quick Look extension. This page fetches the previewed file through the
// extension's esp-preview:// scheme and renders the formats ESP understands.

'use strict';

const content = document.getElementById('content');
const isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
const objectUrls = [];
let readySignalled = false;

const CODE_LANGUAGES = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  javascript: 'javascript',
  jscript: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  html: 'xml',
  htm: 'xml',
  xhtml: 'xml',
  xml: 'xml',
  svg: 'xml',
  xsd: 'xml',
  xsl: 'xml',
  xslt: 'xml',
  plist: 'xml',
  vue: 'xml',
  svelte: 'xml',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  cython: 'python',
  pyx: 'python',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cp: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  'h++': 'cpp',
  hp: 'cpp',
  ipp: 'cpp',
  m: 'objectivec',
  mm: 'objectivec',
  cs: 'csharp',
  java: 'java',
  jav: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  sc: 'scala',
  swift: 'swift',
  php: 'php',
  phtml: 'php',
  php3: 'php',
  php4: 'php',
  php5: 'php',
  phps: 'php',
  ph3: 'php',
  ph4: 'php',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  rbw: 'ruby',
  pl: 'perl',
  pm: 'perl',
  lua: 'lua',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ksh: 'bash',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  groovy: 'groovy',
  gvy: 'groovy',
  gy: 'groovy',
  gsh: 'groovy',
  sql: 'sql',
  dart: 'dart',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hrl: 'erlang',
  escript: 'erlang',
  hs: 'haskell',
  lhs: 'haskell',
  clj: 'clojure',
  cljs: 'clojure',
  cljc: 'clojure',
  edn: 'clojure',
  fs: 'fsharp',
  fsx: 'fsharp',
  fsi: 'fsharp',
  ml: 'ocaml',
  mli: 'ocaml',
  jl: 'julia',
  f: 'fortran',
  for: 'fortran',
  f77: 'fortran',
  f90: 'fortran',
  f95: 'fortran',
  f03: 'fortran',
  f08: 'fortran',
  pas: 'delphi',
  dpr: 'delphi',
  dpk: 'delphi',
  lpr: 'delphi',
  vb: 'vbnet',
  vbhtml: 'vbnet',
  nim: 'nim',
  nimble: 'nim',
  d: 'd',
  di: 'd',
  asm: 'x86asm',
  s: 'armasm',
  wat: 'wasm',
  wast: 'wasm',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  env: 'ini',
  diff: 'diff',
  patch: 'diff',
  r: 'r',
  rmd: 'r',
  mk: 'makefile',
  mak: 'makefile',
  make: 'makefile',
  gmk: 'makefile',
  cmake: 'cmake',
  gradle: 'gradle',
  dockerfile: 'dockerfile',
  graphql: 'graphql',
  gql: 'graphql',
  proto: 'protobuf',
  nix: 'nix',
};

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

function signalReady(ok, message) {
  if (readySignalled) return;
  readySignalled = true;
  window.__quicklookReady = true;
  window.__quicklookError = ok ? '' : String(message || 'Preview failed');
  try {
    window.webkit &&
      window.webkit.messageHandlers &&
      window.webkit.messageHandlers.espQuickLook &&
      window.webkit.messageHandlers.espQuickLook.postMessage({
        type: 'ready',
        ok: !!ok,
        error: ok ? '' : String(message || ''),
      });
  } catch (error) {
    // The message handler is optional in standalone test pages.
  }
}

const loadedScripts = new Map();

function loadScript(source) {
  if (loadedScripts.has(source)) return loadedScripts.get(source);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = source;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loadedScripts.delete(source);
      reject(new Error('Could not load ' + source));
    };
    document.head.appendChild(script);
  });
  loadedScripts.set(source, promise);
  return promise;
}

function stripFrontmatter(source) {
  const match = String(source).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/);
  if (!match || !/^\s*[\w-]+\s*:/m.test(match[1])) return source;
  return String(source).slice(match[0].length);
}

function detectKind(meta) {
  const name = String(meta.name || '').toLowerCase();
  const extension = String(meta.extension || name.split('.').pop() || '').toLowerCase();
  if (['md', 'markdown', 'mdown', 'mkd', 'mdx'].includes(extension)) return 'markdown';
  if (extension === 'epub') return 'epub';
  if (extension === 'cbz') return 'cbz';
  if (extension === 'csv' || extension === 'tsv' || extension === 'tab') return 'csv';
  if (extension === 'dot' || extension === 'gv') return 'dot';
  if (
    name === 'todo.txt' ||
    name === 'done.txt' ||
    name.endsWith('.todo.txt') ||
    name.endsWith('.todotxt') ||
    name.endsWith('.todo')
  ) {
    return 'todo';
  }
  return 'text';
}

function codeLanguageFor(meta) {
  const name = String(meta.name || '').toLowerCase();
  if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
  if (name === 'makefile' || name === 'gnumakefile' || name === 'bsdmakefile') {
    return 'makefile';
  }
  if (name === 'cmakelists.txt') return 'cmake';
  const extension = String(meta.extension || name.split('.').pop() || '').toLowerCase();
  return CODE_LANGUAGES[extension] || null;
}

function clearObjectUrls() {
  for (const url of objectUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      // Best-effort cleanup.
    }
  }
  objectUrls.length = 0;
}

async function fetchMeta() {
  const response = await fetch('meta', { cache: 'no-store' });
  if (!response.ok) throw new Error('The previewed file could not be read');
  const meta = await response.json();
  if (!meta || typeof meta !== 'object') throw new Error('Invalid file metadata');
  return meta;
}

async function fetchText() {
  const response = await fetch('source', { cache: 'no-store' });
  if (!response.ok) throw new Error('The previewed file could not be read');
  return response.text();
}

async function fetchBytes() {
  const response = await fetch('source', { cache: 'no-store' });
  if (!response.ok) throw new Error('The previewed file could not be read');
  return response.arrayBuffer();
}

/* ------------------------------------------------------------------ *
 * Math extraction (before Markdown parsing)
 * ------------------------------------------------------------------ */
function mathPlaceholder(tex, display, chunks) {
  const index = chunks.push({ tex, display: !!display }) - 1;
  const className = 'math-tex' + (display ? ' math-display' : '');
  return (
    '<span class="' + className + '" data-math-index="' + index + '">' +
    escapeHtml(tex) +
    '</span>'
  );
}

function findUnescaped(text, needle, start) {
  let index = text.indexOf(needle, start);
  while (index !== -1) {
    let slashes = 0;
    let cursor = index - 1;
    while (cursor >= 0 && text[cursor] === '\\') {
      slashes++;
      cursor--;
    }
    if (slashes % 2 === 0) return index;
    index = text.indexOf(needle, index + needle.length);
  }
  return -1;
}

function findInlineDollarClose(text, start) {
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (character === '\\') {
      index++;
      continue;
    }
    if (character === '`') {
      let length = 1;
      while (text[index + length] === '`') length++;
      const close = text.indexOf('`'.repeat(length), index + length);
      if (close !== -1) {
        index = close + length - 1;
        continue;
      }
    }
    if (character === '\n') return -1;
    if (character === '$') {
      if (/\s/.test(text[index - 1] || '')) return -1;
      if (/\d/.test(text[index + 1] || '')) return -1;
      return index;
    }
  }
  return -1;
}

function scanMath(text, chunks) {
  let out = '';
  let index = 0;
  const length = text.length;
  while (index < length) {
    const character = text[index];
    if (character === '\\') {
      const next = text[index + 1];
      if (next === '[') {
        const close = findUnescaped(text, '\\]', index + 2);
        if (close !== -1) {
          out += mathPlaceholder(text.slice(index + 2, close), true, chunks);
          index = close + 2;
          continue;
        }
      } else if (next === '(') {
        const close = findUnescaped(text, '\\)', index + 2);
        if (close !== -1) {
          out += mathPlaceholder(text.slice(index + 2, close), false, chunks);
          index = close + 2;
          continue;
        }
      }
      out += character + (next === undefined ? '' : next);
      index += 2;
      continue;
    }

    if (character === '`') {
      let backticks = 1;
      while (text[index + backticks] === '`') backticks++;
      const close = text.indexOf('`'.repeat(backticks), index + backticks);
      if (close !== -1) {
        out += text.slice(index, close + backticks);
        index = close + backticks;
        continue;
      }
      out += '`'.repeat(backticks);
      index += backticks;
      continue;
    }

    if (character === '$') {
      if (text[index + 1] === '$') {
        const close = findUnescaped(text, '$$', index + 2);
        if (close !== -1) {
          out += mathPlaceholder(text.slice(index + 2, close), true, chunks);
          index = close + 2;
          continue;
        }
        out += '$$';
        index += 2;
        continue;
      }
      const next = text[index + 1];
      if (next && !/\s/.test(next) && next !== '$') {
        const close = findInlineDollarClose(text, index + 1);
        if (close !== -1) {
          const tex = text.slice(index + 1, close);
          if (tex.trim()) {
            out += mathPlaceholder(tex, false, chunks);
            index = close + 1;
            continue;
          }
        }
      }
      out += '$';
      index++;
      continue;
    }

    out += character;
    index++;
  }
  return out;
}

function extractMath(source) {
  const chunks = [];
  const lines = String(source).split('\n');
  let out = '';
  let normal = '';
  let fence = null;
  let fenceBuffer = '';

  const flushNormal = () => {
    if (normal) {
      out += scanMath(normal, chunks);
      normal = '';
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const eol = index < lines.length - 1 ? '\n' : '';
    if (fence) {
      fenceBuffer += line + eol;
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.character && close[1].length >= fence.length) {
        out += fenceBuffer;
        fenceBuffer = '';
        fence = null;
      }
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (open) {
      flushNormal();
      fence = { character: open[1][0], length: open[1].length };
      fenceBuffer = line + eol;
      continue;
    }
    normal += line + eol;
  }
  if (fenceBuffer) out += fenceBuffer;
  flushNormal();
  return { text: out, chunks };
}

/* ------------------------------------------------------------------ *
 * Markdown
 * ------------------------------------------------------------------ */
async function renderMath(chunks) {
  if (!chunks.length) return;
  await loadScript('vendor/katex/katex.min.js');
  if (!window.katex) return;
  for (const node of content.querySelectorAll('.math-tex')) {
    const math = chunks[Number(node.getAttribute('data-math-index'))];
    if (!math) continue;
    try {
      window.katex.render(math.tex, node, {
        displayMode: math.display,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'htmlAndMathml',
      });
    } catch (error) {
      node.textContent = math.tex;
      node.classList.add('math-error');
    }
  }
}

async function renderMermaid(blocks) {
  if (!blocks.length) return;
  await loadScript('vendor/mermaid.min.js');
  if (!window.mermaid) throw new Error('Mermaid could not be loaded');
  window.mermaid.initialize({
    startOnLoad: false,
    theme: isDark ? 'dark' : 'neutral',
    securityLevel: 'strict',
    fontFamily: getComputedStyle(document.body).fontFamily,
    flowchart: { useMaxWidth: true, htmlLabels: true },
    sequence: { useMaxWidth: true },
    gantt: { useMaxWidth: true },
    journey: { useMaxWidth: true },
    class: { useMaxWidth: true },
  });
  let sequence = 0;
  for (const block of blocks) {
    sequence++;
    try {
      const result = await window.mermaid.render('ql-mermaid-' + sequence, block.source);
      const host = document.createElement('div');
      host.className = 'mermaid';
      host.innerHTML = result.svg;
      block.pre.replaceWith(host);
    } catch (error) {
      const host = document.createElement('div');
      host.className = 'diagram-error';
      host.textContent = 'Mermaid diagram error: ' + String(error && (error.message || error));
      const pre = document.createElement('pre');
      pre.textContent = block.source;
      host.appendChild(pre);
      block.pre.replaceWith(host);
    }
  }
}

function absoluteSiblingPath(meta, source) {
  const baseUrl = new URL('file://' + encodeURI(String(meta.path || '')));
  const resolved = new URL(source, baseUrl);
  if (resolved.protocol !== 'file:') return null;
  try {
    return decodeURIComponent(resolved.pathname);
  } catch (error) {
    return null;
  }
}

async function resolveMarkdownImages(pending) {
  for (const image of pending) {
    try {
      const response = await fetch('file?path=' + encodeURIComponent(image.absolute), {
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('not readable');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      image.image.src = url;
    } catch (error) {
      const fallback = document.createElement('span');
      fallback.className = 'missing-image';
      fallback.textContent = image.alt
        ? '[image: ' + image.alt + ']'
        : '[image unavailable]';
      image.image.replaceWith(fallback);
    }
  }
}

async function renderMarkdown(source, meta) {
  if (!window.marked || !window.DOMPurify) {
    throw new Error('The Markdown renderer could not be loaded');
  }
  const extracted = extractMath(stripFrontmatter(source));
  let html;
  try {
    html = window.marked.parse(extracted.text, {
      gfm: true,
      breaks: false,
      mangle: false,
      headerIds: false,
    });
  } catch (error) {
    throw new Error('Could not parse this Markdown document');
  }
  html = window.DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'button',
      'select',
      'textarea',
      'style',
      'link',
      'meta',
      'base',
    ],
  });
  const template = document.createElement('template');
  template.innerHTML = html;
  const pendingImages = [];
  for (const image of template.content.querySelectorAll('img')) {
    const source = image.getAttribute('src') || '';
    if (!source || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(source)) continue;
    const absolute = absoluteSiblingPath(meta, source);
    if (!absolute) continue;
    image.setAttribute('data-ql-source', source);
    image.src =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    pendingImages.push({
      image,
      absolute,
      alt: image.getAttribute('alt') || '',
    });
  }
  content.className = '';
  const body = document.createElement('div');
  body.className = 'md-body';
  body.appendChild(template.content);
  content.replaceChildren(body);

  const mermaidBlocks = [];
  for (const code of Array.from(body.querySelectorAll('pre > code'))) {
    const className = String(code.className || '');
    if (/\blanguage-mermaid\b/.test(className) || /\bmermaid\b/.test(className)) {
      const pre = code.parentElement;
      mermaidBlocks.push({ pre, source: code.textContent || '' });
      continue;
    }
    try {
      if (window.hljs) window.hljs.highlightElement(code);
    } catch (error) {
      // Highlighting is an enhancement.
    }
  }

  await resolveMarkdownImages(pendingImages);
  await Promise.all([renderMath(extracted.chunks), renderMermaid(mermaidBlocks)]);
  if (!body.textContent.trim() && !body.querySelector('img, svg, .mermaid')) {
    const empty = document.createElement('p');
    empty.textContent = 'This document is empty.';
    body.appendChild(empty);
  }
}

/* ------------------------------------------------------------------ *
 * Source code and plain text
 * ------------------------------------------------------------------ */
function renderCode(source, meta) {
  const language = codeLanguageFor(meta);
  const known =
    language &&
    window.hljs &&
    typeof window.hljs.getLanguage === 'function' &&
    window.hljs.getLanguage(language);
  content.className = 'code-mode';
  const view = document.createElement('div');
  view.className = 'code-view' + (known ? '' : ' plain-text');
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  if (known) {
    code.className = 'hljs language-' + language;
    try {
      code.innerHTML = window.hljs.highlight(source, {
        language,
        ignoreIllegals: true,
      }).value;
    } catch (error) {
      code.textContent = source;
    }
  } else {
    code.textContent = source;
  }
  pre.appendChild(code);
  view.appendChild(pre);
  content.replaceChildren(view);
  if (!source.trim()) {
    content.className = '';
    content.innerHTML = '<div class="loading-state">This file is empty.</div>';
  }
}

/* ------------------------------------------------------------------ *
 * CSV / TSV
 * ------------------------------------------------------------------ */
function detectDelimiter(text, extension) {
  if (extension === 'tsv' || extension === 'tab') return '\t';
  const line = String(text).split(/\r?\n/).find((item) => item.trim()) || '';
  const candidates = [',', ';', '\t', '|'];
  let best = ',';
  let bestCount = -1;
  for (const candidate of candidates) {
    let count = 0;
    let quoted = false;
    for (const character of line) {
      if (character === '"') quoted = !quoted;
      else if (!quoted && character === candidate) count++;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index++;
        } else {
          quoted = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field.length === 0) {
      quoted = true;
    } else if (character === delimiter) {
      row.push(field);
      field = '';
    } else if (character === '\n' || character === '\r') {
      if (character === '\r' && text[index + 1] === '\n') index++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += character;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  while (rows.length && rows[rows.length - 1].every((value) => value === '')) {
    rows.pop();
  }
  return rows;
}

function renderCsv(source, meta) {
  const extension = String(meta.extension || '').toLowerCase();
  const delimiter = detectDelimiter(source, extension);
  let rows = parseDelimited(source, delimiter);
  if (!rows.length) {
    content.innerHTML = '<div class="loading-state">This table is empty.</div>';
    return;
  }
  const rowLimit = 3000;
  const columnLimit = 200;
  const truncated = rows.length > rowLimit;
  if (truncated) rows = rows.slice(0, rowLimit);
  const header = rows.shift() || [];
  const columns = Math.max(
    header.length,
    ...rows.map((row) => row.length),
    0
  );
  const view = document.createElement('div');
  view.className = 'csv-view';
  const note = document.createElement('p');
  note.className = 'csv-note';
  note.textContent =
    rows.length +
    (rows.length === 1 ? ' row' : ' rows') +
    ' × ' +
    columns +
    (columns === 1 ? ' column' : ' columns') +
    (delimiter === '\t' ? ' · tab-separated' : '') +
    (truncated ? ' · first ' + rowLimit + ' rows shown' : '');
  view.appendChild(note);
  const scroll = document.createElement('div');
  scroll.className = 'csv-scroll';
  const table = document.createElement('table');
  table.className = 'csv-table';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  const numberHead = document.createElement('th');
  numberHead.className = 'row-number';
  numberHead.textContent = '#';
  headRow.appendChild(numberHead);
  const headerCount = Math.min(columns, columnLimit);
  for (let index = 0; index < headerCount; index++) {
    const cell = document.createElement('th');
    cell.textContent = header[index] == null ? '' : header[index];
    headRow.appendChild(cell);
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = document.createElement('tbody');
  rows.forEach((row, rowIndex) => {
    const tr = document.createElement('tr');
    const number = document.createElement('td');
    number.className = 'row-number';
    number.textContent = String(rowIndex + 1);
    tr.appendChild(number);
    for (let index = 0; index < headerCount; index++) {
      const cell = document.createElement('td');
      cell.textContent = row[index] == null ? '' : row[index];
      tr.appendChild(cell);
    }
    body.appendChild(tr);
  });
  table.appendChild(body);
  scroll.appendChild(table);
  view.appendChild(scroll);
  content.replaceChildren(view);
}

/* ------------------------------------------------------------------ *
 * todo.txt
 * ------------------------------------------------------------------ */
function isTodoMetaToken(token) {
  if (token.length > 1 && (token[0] === '+' || token[0] === '@')) return true;
  const colon = token.indexOf(':');
  if (colon <= 0 || colon === token.length - 1) return false;
  const key = token.slice(0, colon);
  const value = token.slice(colon + 1);
  if (/^(?:https?|ftp|file|mailto|ssh|tel)$/i.test(key) && value.startsWith('//')) {
    return false;
  }
  return true;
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

  const meta = [];
  const text = [];
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    if (isTodoMetaToken(token)) {
      if (!meta.includes(token)) meta.push(token);
    } else {
      text.push(token);
    }
  }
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

function todoRelationNumber(task, key) {
  for (const token of task.meta) {
    const colon = token.indexOf(':');
    if (colon <= 0) continue;
    if (token.slice(0, colon).toLowerCase() !== key) continue;
    const value = token.slice(colon + 1);
    if (/^\d+$/.test(value) && Number(value) > 0) return String(Number(value));
  }
  return null;
}

function renderTodo(source) {
  const entries = [];
  String(source)
    .split('\n')
    .forEach((line, index) => {
      const task = parseTodoTask(line);
      if (task) entries.push({ line: index, task });
    });
  if (!entries.length) {
    content.innerHTML = '<div class="loading-state">This todo list is empty.</div>';
    return;
  }
  const done = entries.filter((entry) => entry.task.completed).length;
  const view = document.createElement('div');
  view.className = 'todo-view';
  const summary = document.createElement('p');
  summary.className = 'todo-summary';
  summary.textContent =
    entries.length - done +
    ' open · ' +
    done +
    (done === 1 ? ' completed' : ' completed');
  view.appendChild(summary);
  const list = document.createElement('ul');
  list.className = 'todo-list';

  const byLine = new Map();
  const idMap = new Map();
  entries.forEach((entry) => {
    byLine.set(entry.line, entry);
    const id = todoRelationNumber(entry.task, 'id');
    if (id && !idMap.has(id)) idMap.set(id, entry);
  });
  const parentOf = new Map();
  entries.forEach((entry) => {
    const parentId = todoRelationNumber(entry.task, 'p');
    if (!parentId) return;
    const parent = idMap.get(parentId);
    if (!parent || parent.line === entry.line) return;
    parentOf.set(entry.line, parent.line);
  });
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
    if (parentLine != null && byLine.has(parentLine)) childrenOf.get(parentLine).push(entry);
    else roots.push(entry);
  });

  const appendEntry = (entry, depth) => {
    const { task } = entry;
    const item = document.createElement('li');
    item.className =
      'todo-item' + (task.completed ? ' is-done' : '') + (depth ? ' is-subtask' : '');
    item.style.setProperty('--todo-depth', String(depth));
    const check = document.createElement('span');
    check.className = 'todo-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = task.completed ? '✓' : '';
    const body = document.createElement('div');
    body.className = 'todo-body';
    const main = document.createElement('div');
    main.className = 'todo-main';
    if (task.priority) {
      const priority = document.createElement('span');
      priority.className = 'todo-priority';
      priority.textContent = task.priority;
      main.appendChild(priority);
    }
    const text = document.createElement('span');
    text.className = 'todo-text';
    text.textContent = task.text || task.raw;
    main.appendChild(text);
    body.appendChild(main);
    const meta = document.createElement('div');
    meta.className = 'todo-meta';
    if (task.creationDate) {
      const date = document.createElement('span');
      date.className = 'todo-date';
      date.textContent = 'created ' + task.creationDate;
      meta.appendChild(date);
    }
    if (task.completionDate) {
      const date = document.createElement('span');
      date.className = 'todo-date';
      date.textContent = 'done ' + task.completionDate;
      meta.appendChild(date);
    }
    for (const token of task.meta) {
      const chip = document.createElement('span');
      chip.className =
        'todo-chip' +
        (token.startsWith('+')
          ? ' is-project'
          : token.startsWith('@')
            ? ' is-context'
            : '');
      chip.textContent = token;
      meta.appendChild(chip);
    }
    if (meta.childNodes.length) body.appendChild(meta);
    item.appendChild(check);
    item.appendChild(body);
    list.appendChild(item);
    const children = childrenOf.get(entry.line) || [];
    children.forEach((child) => appendEntry(child, depth + 1));
  };
  roots.forEach((entry) => appendEntry(entry, 0));
  view.appendChild(list);
  content.replaceChildren(view);
}

/* ------------------------------------------------------------------ *
 * Graphviz DOT
 * ------------------------------------------------------------------ */
async function renderDot(source) {
  content.className = '';
  content.innerHTML = '<div class="loading-state">Building graph…</div>';
  if (!source.trim()) {
    content.innerHTML = '<div class="loading-state">This graph is empty.</div>';
    return;
  }
  await loadScript('vendor/viz/viz-global.js');
  if (!window.Viz) throw new Error('Graphviz could not be loaded');
  const viz = await window.Viz.instance();
  try {
    const svg = await viz.renderSVGElement(source);
    const view = document.createElement('div');
    view.className = 'graph-view';
    const canvas = document.createElement('div');
    canvas.className = 'graph-canvas';
    canvas.appendChild(svg);
    view.appendChild(canvas);
    content.replaceChildren(view);
  } catch (error) {
    const view = document.createElement('div');
    view.className = 'graph-error';
    const title = document.createElement('strong');
    title.textContent = 'Graphviz could not render this graph';
    const detail = document.createElement('p');
    detail.textContent = String(error && error.message ? error.message : error);
    const pre = document.createElement('pre');
    pre.textContent = source;
    view.append(title, detail, pre);
    content.replaceChildren(view);
  }
}

/* ------------------------------------------------------------------ *
 * CBZ
 * ------------------------------------------------------------------ */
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

function isCbzJunkName(name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  if (lower.startsWith('__macosx/') || lower.includes('/__macosx/')) return true;
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  return base.startsWith('.') || base === 'thumbs.db' || base === 'desktop.ini';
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

async function renderCbz(bytes) {
  await loadScript('vendor/jszip/jszip.min.js');
  if (!window.JSZip) throw new Error('JSZip could not be loaded');
  const zip = await window.JSZip.loadAsync(bytes);
  const entries = [];
  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const name = String(relativePath || '').replace(/\\/g, '/');
    if (isCbzJunkName(name) || !imageMimeFromName(name)) return;
    entries.push({ name, entry });
  });
  entries.sort((left, right) => naturalCompareNames(left.name, right.name));
  if (!entries.length) throw new Error('No images were found in this CBZ archive');
  if (entries.length > 2000) throw new Error('The CBZ archive contains too many pages');

  const pages = [];
  let total = 0;
  for (const item of entries) {
    let blob = await item.entry.async('blob');
    const mime = imageMimeFromName(item.name);
    if (mime && blob.type !== mime) blob = new Blob([blob], { type: mime });
    total += blob.size;
    if (total > 512 * 1024 * 1024) {
      clearObjectUrls();
      throw new Error('The CBZ pages are too large to unpack');
    }
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    pages.push({ name: item.name, url });
  }

  content.className = 'cbz-mode';
  const view = document.createElement('div');
  view.className = 'cbz-view';
  const host = document.createElement('div');
  host.className = 'cbz-pages';
  const images = [];
  pages.forEach((page, index) => {
    const image = document.createElement('img');
    image.className = 'cbz-page';
    image.alt = page.name;
    image.loading = index < 4 ? 'eager' : 'lazy';
    image.decoding = 'async';
    image.src = page.url;
    host.appendChild(image);
    images.push(image);
  });
  view.appendChild(host);
  const note = document.createElement('p');
  note.className = 'cbz-note';
  note.textContent = pages.length + (pages.length === 1 ? ' page' : ' pages');
  view.appendChild(note);
  content.replaceChildren(view);
  const first = images[0];
  if (first) {
    await Promise.race([
      first.decode().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
  }
}

/* ------------------------------------------------------------------ *
 * EPUB
 * ------------------------------------------------------------------ */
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
    // Keep raw percent escapes if they are invalid.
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
    throw new Error('Invalid XML in this EPUB');
  }
  return doc;
}

async function renderEpub(bytes) {
  await loadScript('vendor/jszip/jszip.min.js');
  if (!window.JSZip || !window.DOMPurify) {
    throw new Error('The EPUB renderer could not be loaded');
  }
  const zip = await window.JSZip.loadAsync(bytes);
  const files = new Map();
  zip.forEach((relativePath, entry) => {
    if (!entry.dir) files.set(normalizeZipPath(relativePath), entry);
  });

  const containerEntry = files.get('META-INF/container.xml');
  if (!containerEntry) throw new Error('The EPUB container.xml was not found');
  const containerDoc = parseEpubXml(await containerEntry.async('string'), false);
  const rootfile = epubElements(containerDoc, 'rootfile')[0];
  if (!rootfile) throw new Error('The EPUB package document was not found');
  const opfPath = rootfile.getAttribute('full-path') || rootfile.getAttribute('fullpath') || '';
  if (!opfPath) throw new Error('The EPUB package document has no path');
  const opfEntry = files.get(normalizeZipPath(opfPath));
  if (!opfEntry) throw new Error('The EPUB package document is missing');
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
  if (!spineItems.length) throw new Error('The EPUB has no readable chapters');
  const spineIndex = new Map();
  spineItems.forEach((item, index) => spineIndex.set(item.path, index));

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
    if (item.mediaType.toLowerCase() !== 'text/css' || !files.has(item.path)) continue;
    try {
      const css = await files.get(item.path).async('string');
      cssBlocks.push(await rewriteCssUrls(css, zipPathDirectory(item.path)));
    } catch (error) {
      // Ignore unreadable stylesheets.
    }
  }
  if (coverPath) {
    const coverUrl = await resourceUrl(coverPath);
    if (coverUrl) {
      cssBlocks.push(
        '.epub-cover{text-align:center;margin:0 0 28px;}' +
          '.epub-cover img{max-width:100%;height:auto;max-height:80vh;}'
      );
    }
  }

  const chapterHtml = [];
  const inlineStyles = [];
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
        // Ignore malformed inline styles.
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
  if (!chapterHtml.length) throw new Error('The EPUB has no readable chapters');

  const background = isDark ? '#14171c' : '#ffffff';
  const foreground = isDark ? '#e6edf3' : '#1f2328';
  const css = [
    ':root{color-scheme:' + (isDark ? 'dark' : 'light') + '}',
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
    'a{color:' + (isDark ? '#7cb7ff' : '#2f6feb') + ';}',
    ...cssBlocks,
    ...inlineStyles,
  ].join('\n');
  const html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>' + css + '</style></head><body>' +
    chapterHtml.join('\n') +
    '</body></html>';

  content.className = 'ebook-mode';
  const frame = document.createElement('iframe');
  frame.className = 'ebook-frame';
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('title', 'EPUB preview');
  content.replaceChildren(frame);
  try {
    const doc = frame.contentDocument;
    if (!doc) throw new Error('No EPUB preview document');
    doc.open();
    doc.write(html);
    doc.close();
  } catch (error) {
    frame.srcdoc = html;
  }
}

/* ------------------------------------------------------------------ *
 * Page bootstrap
 * ------------------------------------------------------------------ */
function showError(title, message) {
  content.className = '';
  content.innerHTML = '';
  const host = document.createElement('div');
  host.className = 'error-state';
  const heading = document.createElement('h1');
  heading.textContent = title;
  const detail = document.createElement('p');
  detail.textContent = String(message || 'The preview could not be generated.');
  host.append(heading, detail);
  content.appendChild(host);
}

async function main() {
  try {
    const meta = await fetchMeta();
    window.__quicklookMeta = meta;
    document.title = meta.name || 'ESP Quick Look';
    const kind = detectKind(meta);
    window.__quicklookKind = kind;
    if (kind === 'markdown') {
      await renderMarkdown(await fetchText(), meta);
    } else if (kind === 'csv') {
      renderCsv(await fetchText(), meta);
    } else if (kind === 'todo') {
      renderTodo(await fetchText());
    } else if (kind === 'dot') {
      await renderDot(await fetchText());
    } else if (kind === 'epub') {
      await renderEpub(await fetchBytes());
    } else if (kind === 'cbz') {
      await renderCbz(await fetchBytes());
    } else {
      renderCode(await fetchText(), meta);
    }
    signalReady(true);
  } catch (error) {
    const message = error && error.message ? error.message : String(error || 'Preview failed');
    showError('Could not preview this file', message);
    signalReady(false, message);
  }
}

window.addEventListener('beforeunload', clearObjectUrls);
main();

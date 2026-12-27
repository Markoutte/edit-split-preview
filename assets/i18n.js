/*
 * Interface localization for ESP.
 *
 * English is the source language: the DOM and the native shells are written in
 * English and this runtime swaps the visible UI chrome to Russian or Chinese.
 * Translations live in i18n-ru.js and i18n-zh.js. Document text, file names and
 * the editor/preview content are never translated.
 */
(function () {
  'use strict';

  const STORE_KEY = 'mdview.language';
  const SUPPORTED = ['system', 'en', 'ru', 'zh'];
  const TEXT_ATTRS = ['title', 'aria-label', 'placeholder', 'aria-description'];
  // Roots whose contents belong to the user's document rather than the UI.
  const SKIP_SELECTOR = [
    'script', 'style', 'textarea', 'noscript', 'svg',
    '#editor', '.CodeMirror', '#preview', '#viewer-content', '#chart-body',
    '#chart-legend', '#code-input', '#code-highlight', '#code-gutter',
    '#dot-search-results', '#code-panel-list', '#status-doc-name',
    '#companion-title',
    '.project-name', '.recent-name', '.recent-dir', '.chrome-tab-title',
    '.project-tab-title', '.breadcrumb-menu button',
    '.footnote-item-quote', '.footnote-item-text',
    '.footnote-popup-quote', '.footnote-popup-text',
    '.footnote-highlight', '.footnote-marker'
  ].join(',');
  // User data that can sit inside an explicitly translatable rich-view
  // container. This always wins over `.i18n-ui`.
  const HARD_SKIP_SELECTOR = [
    '.todo-suggest-item', '.todo-text', '.todo-chip',
    '.reader-epub-toc option',
    '.csv-sort-label', '.csv-sort-indicator',
    '.syntax-issues-list'
  ].join(',');

  const catalogs = {
    ru: window.ESP_I18N_RU || { messages: {}, patterns: [] },
    zh: window.ESP_I18N_ZH || { messages: {}, patterns: [] },
  };

  let preference = 'system';
  let locale = 'en';
  let platform = '';
  let observer = null;
  const textState = new WeakMap();
  const attributeState = new WeakMap();

  function normalizePreference(value) {
    const normalized = String(value || '').toLowerCase();
    return SUPPORTED.includes(normalized) ? normalized : 'system';
  }

  function resolvePreference(value) {
    if (value !== 'system') return value;
    const language = String(
      (navigator.languages && navigator.languages[0]) ||
        navigator.language ||
        'en'
    ).toLowerCase();
    if (language.indexOf('ru') === 0) return 'ru';
    if (language.indexOf('zh') === 0) return 'zh';
    return 'en';
  }

  function readPreference() {
    try {
      return normalizePreference(localStorage.getItem(STORE_KEY) || 'system');
    } catch (error) {
      return 'system';
    }
  }

  function writePreference(value) {
    try {
      localStorage.setItem(STORE_KEY, value);
    } catch (error) {
      // A private/restricted web view may refuse localStorage; the choice still
      // applies for the rest of this session.
    }
  }

  function translateCore(text) {
    const catalog = catalogs[locale];
    if (!catalog || locale === 'en') return text;
    const messages = catalog.messages || {};
    if (Object.prototype.hasOwnProperty.call(messages, text)) {
      return String(messages[text]);
    }
    const patterns = catalog.patterns || [];
    for (let index = 0; index < patterns.length; index++) {
      const entry = patterns[index];
      const match = entry[0].exec(text);
      if (!match) continue;
      const translated = entry[1](match);
      if (typeof translated === 'string' && translated) return translated;
    }
    return text;
  }

  function applyPlatform(text) {
    if (platform !== 'mac' || typeof text !== 'string') return text;
    return text.replace(/Ctrl-click/g, '⌘-click').replace(/Ctrl\+/g, '⌘');
  }

  function parentTag(node) {
    return node && node.parentElement ? node.parentElement.tagName : '';
  }

  function finalizeText(node, translated, source) {
    let output = applyPlatform(translated);
    if (platform === 'mac' && parentTag(node) === 'KBD') {
      if (source === 'Ctrl') output = '⌘';
      else if (source === 'F11') output = '⌃⌘F';
    }
    return output;
  }

  function shouldSkipNode(node) {
    const element =
      node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!element || !element.closest) return true;
    if (element.closest(HARD_SKIP_SELECTOR)) return true;
    if (element.closest('.i18n-ui')) return false;
    return !!element.closest(SKIP_SELECTOR);
  }

  function stateForText(node) {
    let state = textState.get(node);
    if (!state) {
      state = { source: null, applied: null };
      textState.set(node, state);
    }
    return state;
  }

  function translateTextNode(node, force) {
    const value = node.nodeValue;
    if (value == null || !/\S/.test(value)) return;
    if (shouldSkipNode(node)) return;
    const state = stateForText(node);
    if (!force && state.applied === value) return;
    const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(value);
    const leading = match ? match[1] : '';
    const trailing = match ? match[3] : '';
    const rawCore = match ? match[2] : value;
    const core = rawCore.replace(/\s+/g, ' ').trim();
    let source = core;
    if (force && state.source != null) {
      source = state.source;
    }
    state.source = source;
    const translated = translateCore(source);
    const output = finalizeText(node, translated, source);
    const nextValue = leading + output + trailing;
    state.applied = nextValue;
    if (nextValue !== value) node.nodeValue = nextValue;
  }

  function attributeBucket(element) {
    let bucket = attributeState.get(element);
    if (!bucket) {
      bucket = { source: {}, applied: {} };
      attributeState.set(element, bucket);
    }
    return bucket;
  }

  function translateAttribute(element, attr, force) {
    if (!element || !element.hasAttribute || !element.hasAttribute(attr)) return;
    if (shouldSkipNode(element)) return;
    const value = element.getAttribute(attr);
    if (value == null || !/\S/.test(value)) return;
    const bucket = attributeBucket(element);
    if (!force && bucket.applied[attr] === value) return;
    let source;
    if (force && bucket.source[attr] != null) {
      source = bucket.source[attr];
    } else {
      source = value.replace(/\s+/g, ' ').trim();
    }
    bucket.source[attr] = source;
    const output = applyPlatform(translateCore(source));
    bucket.applied[attr] = output;
    if (output !== value) element.setAttribute(attr, output);
    else bucket.applied[attr] = value;
  }

  function translateTree(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) {
      if (!shouldSkipNode(root)) translateTextNode(root, false);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) {
      return;
    }
    if (shouldSkipNode(root)) {
      // A rich view (CSV, todo.txt, a PDF reader) is rendered inside the
      // skipped preview subtree. Its chrome is marked `.i18n-ui`; look for
      // those explicit islands without walking the document content itself.
      if (!root.querySelectorAll) return;
      if (root.closest && root.closest(HARD_SKIP_SELECTOR)) return;
      root.querySelectorAll('.i18n-ui').forEach((element) => {
        if (element.closest(HARD_SKIP_SELECTOR)) return;
        translateTree(element);
      });
      return;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return shouldSkipNode(node)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) translateTextNode(walker.currentNode, false);
    const elements = [];
    if (root.nodeType === Node.ELEMENT_NODE) elements.push(root);
    if (root.querySelectorAll) elements.push(...root.querySelectorAll('*'));
    for (const element of elements) {
      if (shouldSkipNode(element)) continue;
      for (const attr of TEXT_ATTRS) {
        if (element.hasAttribute(attr)) translateAttribute(element, attr, false);
      }
    }
  }

  function applyAll() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return shouldSkipNode(node)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) translateTextNode(walker.currentNode, true);
    const elements = document.body.querySelectorAll('*');
    for (const element of elements) {
      if (shouldSkipNode(element)) continue;
      for (const attr of TEXT_ATTRS) {
        if (element.hasAttribute(attr)) translateAttribute(element, attr, true);
      }
    }
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'characterData') {
          if (!shouldSkipNode(record.target)) translateTextNode(record.target, false);
        } else if (record.type === 'childList') {
          for (const node of record.addedNodes) {
            if (node.nodeType === Node.TEXT_NODE) {
              if (!shouldSkipNode(node)) translateTextNode(node, false);
            } else if (node.nodeType === Node.ELEMENT_NODE) {
              translateTree(node);
            }
          }
        } else if (record.type === 'attributes') {
          if (
            TEXT_ATTRS.includes(record.attributeName) &&
            !shouldSkipNode(record.target)
          ) {
            translateAttribute(record.target, record.attributeName, false);
          }
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: TEXT_ATTRS,
    });
  }

  function setPreference(value) {
    preference = normalizePreference(value);
    locale = resolvePreference(preference);
    writePreference(preference);
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : locale;
    applyAll();
    return locale;
  }

  function setPlatform(value) {
    const next = value || '';
    if (platform === next) return;
    platform = next;
    applyAll();
  }

  function t(text) {
    return applyPlatform(translateCore(String(text == null ? '' : text)));
  }

  const api = {
    get locale() {
      return locale;
    },
    get preference() {
      return preference;
    },
    setPreference,
    setPlatform,
    t,
    translate: t,
    apply: applyAll,
  };
  window.espI18n = api;
  window.espT = t;

  preference = readPreference();
  locale = resolvePreference(preference);
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : locale;
  applyAll();
  startObserver();
  // Expose a synchronous refresh for the native shell after it sets platform.
  window.addEventListener('DOMContentLoaded', () => applyAll());
})();

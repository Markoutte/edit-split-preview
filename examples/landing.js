// ESP landing page sample: small, dependency-free progressive enhancement.

(function () {
  'use strict';

  var root = document.documentElement;

  function storedTheme() {
    try {
      return window.localStorage.getItem('esp-theme');
    } catch (error) {
      return null;
    }
  }

  function storeTheme(theme) {
    try {
      window.localStorage.setItem('esp-theme', theme);
    } catch (error) {
      /* Storage can be disabled; the theme still changes for this page. */
    }
  }

  function applyTheme(theme) {
    var dark = theme === 'dark';
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    var toggle = document.getElementById('theme-switch');
    if (toggle) {
      toggle.checked = dark;
      toggle.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    }
  }

  var theme = storedTheme();
  if (!theme) {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  }
  applyTheme(theme);

  var themeToggle = document.getElementById('theme-switch');
  if (themeToggle) {
    themeToggle.addEventListener('change', function () {
      var next = themeToggle.checked ? 'dark' : 'light';
      applyTheme(next);
      storeTheme(next);
    });
  }

  var demo = document.getElementById('mode-demo');
  var modeButtons = Array.prototype.slice.call(document.querySelectorAll('[data-mode]'));
  modeButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      var mode = button.getAttribute('data-mode');
      if (!demo || !mode) return;
      demo.setAttribute('data-mode', mode);
      modeButtons.forEach(function (other) {
        other.setAttribute('aria-pressed', String(other === button));
      });
    });
  });

  var filter = document.getElementById('feature-filter');
  var cards = Array.prototype.slice.call(document.querySelectorAll('.feature'));
  var empty = document.getElementById('filter-empty');
  if (filter && cards.length) {
    filter.addEventListener('input', function () {
      var query = filter.value.trim().toLowerCase();
      var shown = 0;
      cards.forEach(function (card) {
        var haystack = (
          card.textContent + ' ' + (card.getAttribute('data-keywords') || '')
        ).toLowerCase();
        var match = !query || haystack.indexOf(query) !== -1;
        card.hidden = !match;
        if (match) shown += 1;
      });
      if (empty) empty.hidden = shown !== 0;
    });
  }

  var year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());
})();

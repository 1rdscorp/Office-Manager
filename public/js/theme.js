/* Light or dark colours, chosen before the page is drawn so it never flashes.
   The setting (Settings → Appearance) is on <html data-theme="system|light|dark">. */
(function () {
  'use strict';
  var root = document.documentElement;
  var choice = root.getAttribute('data-theme') || 'system';
  var query = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function apply() {
    var dark = choice === 'dark' || (choice === 'system' && query && query.matches);
    root.classList.toggle('dark', Boolean(dark));
  }
  apply();
  if (query && query.addEventListener) query.addEventListener('change', apply);
})();

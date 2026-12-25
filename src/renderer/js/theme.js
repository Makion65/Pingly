'use strict';
// Theme registry + applier. The palettes themselves live in styles/theme.css
// as [data-theme="..."] token blocks; this file only knows the list of valid
// ids and switches the <html data-theme> attribute. Loaded before app.js.
(function () {
  'use strict';

  const THEMES = [
    { id: 'aurora',      name: 'Dark Aurora',  tag: 'Purple & pink on deep violet' },
    { id: 'crystal',     name: 'Crystal',      tag: 'Fresh pastel & ice' },
    { id: 'champagne',   name: 'Champagne',    tag: 'Warm gold & amber' },
    { id: 'sea-glass',   name: 'Sea Glass',    tag: 'Coastal sage & mist' },
    { id: 'rose-quartz', name: 'Rose Quartz',  tag: 'Twilight lilac & blush' },
    { id: 'sunset',      name: 'Sunset',       tag: 'Vivid gradient glass' },
    { id: 'borealis',    name: 'Borealis',     tag: 'Aurora green over navy' }
  ];

  const VALID_IDS = new Set(THEMES.map((t) => t.id));

  function apply(id) {
    const next = VALID_IDS.has(id) ? id : 'aurora';
    if (next === 'aurora') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', next);
    return next;
  }

  window.PinglyTheme = { THEMES, VALID_IDS, apply };
})();
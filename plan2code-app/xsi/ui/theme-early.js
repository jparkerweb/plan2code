// A classic script in <head>, since the page's CSP allows no inline script: it
// paints the last theme XSI read before the first paint, and leaves
// window.xsiTheme for app.js to paint the next one with. With nothing saved, or
// anything off, the colors in tokens.css stand.
(function () {
  var KEY = 'xsi:theme';
  var COLORS = ['bg', 'panel', 'panel-2', 'ink', 'ink-2', 'ink-3', 'rule', 'rule-2', 'ok', 'warn', 'stage', 'focus', 'scrim', 'accent', 'accent-soft', 'accent-ink', 'accent-line'];
  var ACCENT = ['accent', 'accent-soft', 'accent-ink', 'accent-line'];
  var RADII = {
    sharp: { 'radius-2xs': '0', 'radius-xs': '0', 'radius-sm': '2px', 'radius-md': '2px', radius: '2px', 'radius-lg': '2px' },
    soft: {},
    round: { 'radius-2xs': '4px', 'radius-xs': '7px', 'radius-sm': '11px', 'radius-md': '14px', radius: '18px', 'radius-lg': '28px' },
  };
  var SET = COLORS.concat(['sans', 'serif', 'mono'], Object.keys(RADII.round));

  var system = window.matchMedia('(prefers-color-scheme: dark)');
  var shown = null;

  function paint(theme) {
    var root = document.documentElement;
    // A theme with one half keeps it; "system" follows the computer's setting.
    var halves = theme && theme.halves;
    var picked = halves && halves.length === 1 ? halves[0] : theme && theme.mode;
    var mode = picked === 'light' || picked === 'dark' ? picked : system.matches ? 'dark' : 'light';
    shown = theme;
    root.setAttribute('data-theme', mode);
    root.style.colorScheme = mode;
    SET.forEach(function (name) { root.style.removeProperty('--' + name); });
    var faces = document.getElementById('theme-fonts');
    if (faces) faces.remove();
    if (!theme) return;
    var shades = theme.accent && theme.accent[mode];
    if (shades) ACCENT.forEach(function (name, i) { root.style.setProperty('--' + name, shades[i]); });
    var values = theme.values;
    if (!values) return;
    var half = values.halves[mode] || values.halves.light || values.halves.dark;
    COLORS.forEach(function (name) { root.style.setProperty('--' + name, half[name]); });
    root.style.setProperty('--sans', values.fonts.text);
    root.style.setProperty('--serif', values.fonts.headings);
    root.style.setProperty('--mono', values.fonts.code);
    var radii = RADII[values.corners] || {};
    Object.keys(radii).forEach(function (name) { root.style.setProperty('--' + name, radii[name]); });
    var css = values.fontFaces.map(function (face) {
      return '@font-face{font-family:"' + face.family + '";src:url("vendor/' + face.file + '") format("woff2");font-weight:' + face.weight + ';font-display:swap}';
    }).join('\n');
    if (css) {
      var style = document.createElement('style');
      style.id = 'theme-fonts';
      style.textContent = css;
      document.head.appendChild(style);
    }
  }

  system.addEventListener('change', function () { paint(shown); });

  window.xsiTheme = {
    paint: function (theme) {
      try {
        paint(theme);
        localStorage.setItem(KEY, JSON.stringify(theme));
      } catch (e) {
        paint(null);
      }
    },
  };
  try {
    paint(JSON.parse(localStorage.getItem(KEY)));
  } catch (e) {
    paint(null);
  }
})();

// Runs in <head>, before the first paint (a plain script, not a module, so the
// parser waits for it): puts the theme and the highlight the console last told
// the shell on <html>, so a relaunch opens in the right colors with no flash.
// app.js keeps the same two keys current (applyLooks). A script of its own
// because the page's CSP allows no inline script.
(function () {
  var root = document.documentElement;
  var theme = 'dark';
  var shades = null;
  try {
    var saved = localStorage.getItem('p2c-app:theme');
    if (saved === 'light' || saved === 'dark') theme = saved;
    var accent = JSON.parse(localStorage.getItem('p2c-app:accent'));
    // The shades are saved as { light, dark }; an older launch saved only the
    // dark four as an array, which is simply ignored.
    if (accent && !Array.isArray(accent) && Array.isArray(accent[theme]) && accent[theme].length === 4) shades = accent[theme];
  } catch (e) {
    // Nothing saved, or storage is blocked: the dark default and Ocean stand.
  }
  // The window opens hidden and app.js shows it on the first paint. Should that
  // module never get as far (a script error), this shows it after a while, so
  // the app is never left invisible.
  setTimeout(function () {
    try {
      window.__TAURI__.window.getCurrentWindow().show();
    } catch (e) {
      // No window API here: nothing to show.
    }
  }, 6000);
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  if (shades) {
    var names = ['--accent', '--accent-soft', '--accent-ink', '--accent-line'];
    for (var i = 0; i < names.length; i += 1) {
      if (/^#[0-9a-f]{6}$/i.test(shades[i])) root.style.setProperty(names[i], shades[i]);
    }
  }
  // The theme's own values (colors per half, fonts, corners, font files), saved
  // by app.js applyLooks() as p2c-app:theme-values: painted here so a relaunch
  // shows the theme before any console runs. The same rules as meter.js
  // themeValuesFrom(), kept small: anything off drops the key, and Default
  // (tokens.css) stands.
  var values = null;
  try {
    values = JSON.parse(localStorage.getItem('p2c-app:theme-values'));
  } catch (e) {
    values = null;
  }
  if (!values) return;
  var COLORS = ['bg', 'panel', 'panel-2', 'ink', 'ink-2', 'ink-3', 'rule', 'rule-2', 'ok', 'warn', 'stage', 'focus', 'scrim', 'accent', 'accent-soft', 'accent-ink', 'accent-line'];
  var RADII = {
    sharp: { 'radius-2xs': '0', 'radius-xs': '0', 'radius-sm': '2px', 'radius-md': '2px', radius: '2px', 'radius-lg': '2px' },
    soft: {},
    round: { 'radius-2xs': '4px', 'radius-xs': '7px', 'radius-sm': '11px', 'radius-md': '14px', radius: '18px', 'radius-lg': '28px' },
  };
  var hex = /^#[0-9a-f]{6}$/i;
  var scrim = /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d{1,3})\)$/;
  var family = /^(?:"[A-Za-z0-9 -]+"|'[A-Za-z0-9 -]+'|[A-Za-z0-9-][A-Za-z0-9 -]*)$/;
  var generic = ['serif', 'sans-serif', 'monospace', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'ui-rounded'];
  function stackOk(s) {
    if (typeof s !== 'string' || s.length > 200) return false;
    var items = s.split(',');
    for (var k = 0; k < items.length; k += 1) {
      items[k] = items[k].trim();
      if (!family.test(items[k])) return false;
    }
    return generic.indexOf(items[items.length - 1]) >= 0;
  }
  function valid(v) {
    if (typeof v !== 'object' || Array.isArray(v) || !v.halves || typeof v.halves !== 'object' || !v.fonts) return false;
    if (!Object.prototype.hasOwnProperty.call(RADII, v.corners)) return false;
    if (!stackOk(v.fonts.text) || !stackOk(v.fonts.headings) || !stackOk(v.fonts.code)) return false;
    var halves = Object.keys(v.halves);
    if (!halves.length) return false;
    for (var h = 0; h < halves.length; h += 1) {
      var colors = v.halves[halves[h]];
      if ((halves[h] !== 'light' && halves[h] !== 'dark') || !colors || typeof colors !== 'object') return false;
      for (var c = 0; c < COLORS.length; c += 1) {
        var value = colors[COLORS[c]];
        if (typeof value !== 'string' || !(hex.test(value) || (COLORS[c] === 'scrim' && scrim.test(value)))) return false;
      }
    }
    if (!Array.isArray(v.fontFaces) || v.fontFaces.length > 6) return false;
    for (var f = 0; f < v.fontFaces.length; f += 1) {
      var face = v.fontFaces[f];
      if (!face || typeof face.family !== 'string' || !/^[A-Za-z0-9 -]{1,60}$/.test(face.family)) return false;
      if (typeof face.file !== 'string' || !/^fonts\/[a-z0-9-]+\.woff2$/.test(face.file)) return false;
      if (typeof face.weight !== 'string' || !/^\d{3} \d{3,4}$/.test(face.weight)) return false;
    }
    return true;
  }
  if (!valid(values)) {
    try {
      localStorage.removeItem('p2c-app:theme-values');
    } catch (e) {
      // Blocked storage: nothing was painted, so nothing to undo.
    }
    return;
  }
  var half = values.halves[theme] || values.halves.light || values.halves.dark;
  for (var n = 0; n < COLORS.length; n += 1) root.style.setProperty('--' + COLORS[n], half[COLORS[n]]);
  root.style.setProperty('--sans', values.fonts.text);
  root.style.setProperty('--serif', values.fonts.headings);
  root.style.setProperty('--mono', values.fonts.code);
  var radii = RADII[values.corners];
  for (var r in radii) root.style.setProperty('--' + r, radii[r]);
  if (values.fontFaces.length) {
    var css = '';
    for (var g = 0; g < values.fontFaces.length; g += 1) {
      var ff = values.fontFaces[g];
      css += '@font-face{font-family:"' + ff.family + '";src:url("vendor/' + ff.file + '") format("woff2");font-weight:' + ff.weight + ';font-style:normal;font-display:swap}\n';
    }
    var style = document.createElement('style');
    style.id = 'theme-fonts';
    style.textContent = css;
    document.head.appendChild(style);
  }
})();

// overview-page.mjs: the Visual overview style kit. Frozen console tokens,
// the one table of status words, one function per block, the freehand SVG
// sanitizer, the gap banner, the footer stamp and the page itself. Every
// drawn element a check counts carries data-ov (its kind) and data-ov-src
// (its source id). The page has no script, no link and no request.
//
// The briefing frame: every picture draws inside one page frame (a sticky
// title row with an optional progress ring, a sticky tab strip, one panel per
// tab). A picture entry may carry:
//   tabs: [{ id, label }]   ids match /^[a-z][a-z-]{0,30}$/, Glossary last
//   ring(data, model)       returns { done, of, label } or null
//   knows(src, model)       true when the picture's sources hold `src`; every src in
//                           diagrams, explain and glossary is walked
//   sourceName              "the plan": how a gap names the sources
// and puts a block on a tab by wrapping it as { tab, block }. A block with no
// tab goes on the picture's first tab; a tab with nothing on it is not drawn.

import { stamp } from "./common.mjs";
import { layoutFlow, CARD_W, CARD_H } from "./overview-layout.mjs";
import { diagramBlock } from "./overview-diagram.mjs";

// The flow is laid out in px at the default 16 px font and drawn in rem, so the
// cards, their places and the arrows grow with the reader's font setting along
// with the rem-sized text inside each card.
const rem = (px) => `${+(px / 16).toFixed(4)}rem`;

/* ------------------------------------------------------------------ tokens */

// The standard theme's values from src/web-console/public/styles/tokens.css:
// the first :root block and :root[data-theme="dark"]. Skills do not ship
// tokens.css, so this is a copy; the drift test in test-script-overview.mjs
// fails when the two disagree.
export const TOKENS = Object.freeze({
  light: Object.freeze({
    "--bg": "#f6f3ee",
    "--panel": "#ffffff",
    "--panel-2": "#fbf9f6",
    "--ink": "#1d1a17",
    "--ink-2": "#5d564d",
    "--ink-3": "#756e62",
    "--rule": "#e4ddd1",
    "--rule-2": "#cfc6b6",
    "--accent": "#206cc3",
    "--accent-soft": "#ecf2f9",
    "--accent-ink": "#ffffff",
    "--accent-line": "#9ab4d3",
    "--ok": "#2f6b45",
    "--ok-soft": "#e4f0e8",
    "--stage": "#8f620f",
    "--stage-soft": "#fbf0d8",
    "--warn": "#9c3327",
    "--warn-soft": "#fbe7e3",
    "--warn-ink": "#ffffff",
    "--focus": "#1f6feb",
  }),
  dark: Object.freeze({
    "--bg": "#171513",
    "--panel": "#201d1a",
    "--panel-2": "#262220",
    "--ink": "#f0ece5",
    "--ink-2": "#b6afa3",
    "--ink-3": "#9a9285",
    "--rule": "#332e29",
    "--rule-2": "#46403a",
    "--accent": "#619fe5",
    "--accent-soft": "#1a2533",
    "--accent-ink": "#0c1117",
    "--accent-line": "#3d5978",
    "--ok": "#74c28f",
    "--ok-soft": "#1c2d22",
    "--stage": "#e0ab4c",
    "--stage-soft": "#332a17",
    "--warn": "#f0897a",
    "--warn-soft": "#34201d",
    "--warn-ink": "#1a0f0d",
    "--focus": "#6aa3ff",
  }),
});

const SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, "Cascadia Mono", Menlo, Consolas, monospace';

/* ------------------------------------------------------------------ states */

// Every status is an icon, a word and a color, never color alone. `look`
// changes the card's border: hollow, dashed, outlined or gray.
export const STATES = Object.freeze({
  decided: { icon: "✓", word: "Decided", color: "--ok" },
  done: { icon: "✓", word: "Done", color: "--ok" },
  open: { icon: "○", word: "Open", color: "--ink-2", look: "hollow" },
  blocked: { icon: "🔒", word: "Blocked", color: "--stage", look: "dashed" },
  "in-progress": { icon: "◐", word: "In progress", color: "--accent" },
  warn: { icon: "⚠", word: "Worth a look", color: "--warn" },
  faulty: { icon: "✕", word: "Faulty step", color: "--warn", look: "outlined" },
  guess: { icon: "?", word: "Guess", color: "--stage", look: "dashed" },
  revised: { icon: "🔄", word: "Revised", color: "--accent" },
  added: { icon: "🆕", word: "Added", color: "--accent" },
  "not-reached": { icon: "…", word: "Not reached yet", color: "--ink-3", look: "gray" },
  info: { icon: "•", word: "", color: "--ink-2" },
});

/* ------------------------------------------------------------------ escape */

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escape text for an HTML text node or a quoted attribute. */
export function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

const attr = (name, value) => ` ${name}="${esc(value)}"`;
const tag = (kind, src) => `${attr("data-ov", kind)}${src === undefined ? "" : attr("data-ov-src", src)}`;
const words = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* --------------------------------------------------------------------- css */

export const GLOSSARY_TAB = Object.freeze({ id: "glossary", label: "Glossary" });
const TAB_ID_RE = /^[a-z][a-z-]{0,30}$/;
const SOLO_TAB = Object.freeze({ id: "overview", label: "Overview" });
const RING_R = 24;
const RING_C = 2 * Math.PI * RING_R;

const tokenLines = (set) =>
  Object.entries(set)
    .map(([k, v]) => `${k}:${v};`)
    .join("");

/**
 * The tab rules for a page with these tabs (ids only): a panel is hidden
 * only where :has() works, so an old browser shows every panel stacked.
 */
function tabCss(ids) {
  if (ids.length < 2) return "";
  const show = ids.map((id) => `body:has(#ov-tab-${id}:checked) #ov-panel-${id}{display:block}`).join("\n");
  const on = ids.map((id) => `body:has(#ov-tab-${id}:checked) label[for="ov-tab-${id}"]{color:var(--accent);border-bottom-color:var(--accent);background:var(--accent-soft)}`).join("\n");
  const focus = ids.map((id) => `body:has(#ov-tab-${id}:focus-visible) label[for="ov-tab-${id}"]{outline:2px solid var(--focus);outline-offset:-2px}`).join("\n");
  return `@supports selector(:has(*)){
.ov-multi .ov-tabpanel{display:none}
${show}
${on}
${focus}
}`;
}

/** The page's whole stylesheet. Font sizes in rem so the page reads at 200 percent zoom. `tabIds` adds the tab rules. */
export function pageCss(tabIds = []) {
  const light = `${tokenLines(TOKENS.light)}color-scheme:light;`;
  const dark = `${tokenLines(TOKENS.dark)}color-scheme:dark;`;
  return `
:root{${light}--sans:${SANS};--mono:${MONO}}
@media (prefers-color-scheme: dark){html:not(:has(#ov-flip:checked)){${dark}}}
@media (prefers-color-scheme: light){html:has(#ov-flip:checked){${dark}}}
*{box-sizing:border-box}
html{font-size:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:0.9375rem/1.55 var(--sans)}
.ov-wrap{max-width:94rem;margin:0 auto;padding:1.75rem 1.75rem 2.5rem}
.ov-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;margin:-1px;padding:0;border:0}
.ov-flip-label{position:absolute;top:1rem;right:1.25rem;z-index:7;font-size:0.8125rem;background:var(--panel);color:var(--ink);border:1px solid var(--rule-2);border-radius:999px;padding:0.375rem 0.875rem;cursor:pointer;user-select:none}
#ov-flip:focus-visible+.ov-flip-label{outline:2px solid var(--focus);outline-offset:2px}
.ov-eyebrow{font-size:0.75rem;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3);font-weight:600;margin:0 0 0.375rem;padding-right:12rem}
.ov-pin{position:sticky;top:0;z-index:6;background:var(--bg);margin:0 -1.75rem 1.125rem;padding:0.25rem 1.75rem 0;border-bottom:1px solid var(--rule)}
.ov-head{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:3.5rem;margin:0 0 0.375rem}
h1{font-size:1.75rem;line-height:1.2;margin:0}
h2{font-size:0.9375rem;margin:0 0 0.625rem}
.ov-note{color:var(--ink-2);margin:0 0 1.125rem}
.ov-ring{display:flex;align-items:center;gap:0.625rem;flex:none}
.ov-ring svg{display:block;width:3.5rem;height:3.5rem}
.ov-ring-track{fill:none;stroke:var(--rule-2);stroke-width:5}
.ov-ring-arc{fill:none;stroke:var(--accent);stroke-width:5;stroke-linecap:round}
.ov-ring-text{display:flex;flex-direction:column;line-height:1.25}
.ov-ring-text b{font-size:1.125rem}
.ov-ring-text span{font-size:0.75rem;color:var(--ink-2)}
.ov-tabs{display:flex;gap:0.25rem;overflow-x:auto}
.ov-tabs label{flex:none;cursor:pointer;user-select:none;font-size:0.84375rem;font-weight:600;color:var(--ink-2);padding:0.5rem 0.875rem;border-bottom:3px solid transparent;border-radius:6px 6px 0 0}
.ov-tabs label:hover{color:var(--ink);background:var(--panel-2)}
.ov-tabpanel{display:block}
.ov-block{margin:0 0 1.125rem}
.ov-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(18rem,1fr));gap:0.875rem;margin:0 0 1.125rem;align-items:start}
.ov-row>.ov-block{margin:0}
.ov-panel{background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:0.875rem 1rem}
.ov-banner{border-radius:10px;padding:0.875rem 1.125rem;background:var(--accent-soft);border:1px solid var(--accent-line)}
.ov-banner .ov-label{font-size:0.75rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--accent);margin:0 0 0.25rem}
.ov-banner p{margin:0}
.ov-banner .ov-detail{margin-top:0.375rem;font-size:0.8125rem;color:var(--ink-2)}
.ov-banner-not-proven{background:var(--stage-soft);border:1px dashed var(--stage)}
.ov-banner-not-proven .ov-label{color:var(--stage)}
.ov-gaps{background:var(--warn-soft);border:1px solid var(--warn);border-radius:10px;padding:0.875rem 1.125rem;margin:0 0 1.125rem}
.ov-gaps p{margin:0 0 0.25rem;font-weight:700;color:var(--ink)}
.ov-gaps ul{margin:0;padding-left:1.25rem}
.ov-progress p{margin:0 0 0.375rem}
.ov-progress svg{display:block;width:100%;height:0.75rem}
.ov-gauges{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:0.75rem 1.125rem}
.ov-gauge-top{display:flex;justify-content:space-between;gap:0.5rem;font-size:0.8125rem}
.ov-gauge-top b{font-weight:600}
.ov-gauge svg{display:block;width:100%;height:0.75rem;margin:0.375rem 0}
.ov-phbar svg{display:block;width:100%;height:0.75rem;margin:0.375rem 0}
.ov-gauge .ov-verdict{font-size:0.8125rem}
.ov-meets .ov-verdict{color:var(--ok)}
.ov-below .ov-verdict{color:var(--warn);font-weight:600}
.ov-track{fill:var(--panel-2);stroke:var(--rule)}
.ov-fill-ok{fill:var(--ok)}
.ov-fill-low{fill:var(--warn)}
.ov-fill-on{fill:var(--accent)}
.ov-mark{stroke:var(--ink);stroke-width:2}
.ov-warnings{display:flex;flex-direction:column;gap:0.5rem}
.ov-warning{display:flex;gap:0.625rem;align-items:flex-start;background:var(--stage-soft);border-left:4px solid var(--stage);border-radius:6px;padding:0.5rem 0.75rem;font-size:0.84375rem}
.ov-warning .ov-icon{color:var(--stage);font-weight:700}
.ov-warning p{margin:0}
.ov-main{display:grid;grid-template-columns:minmax(0,1fr) 18rem;gap:1.125rem;align-items:start;margin:0 0 1.125rem}
.ov-main>.ov-block{margin:0}
.ov-flowbox{background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:1rem 1.125rem}
.ov-scroll{overflow-x:auto;padding-bottom:0.375rem}
.ov-canvas{position:relative}
.ov-canvas>svg{position:absolute;inset:0;overflow:visible;pointer-events:none}
.ov-link{fill:none;stroke:var(--ink-3);stroke-width:2}
.ov-link-unblocks,.ov-link-calls{stroke:var(--ok)}
.ov-link-fails-to,.ov-link-blocked-by{stroke:var(--warn)}
.ov-link-changes-with{stroke:var(--accent)}
.ov-link.ov-dashed{stroke-dasharray:5 4}
@keyframes ov-flow{to{stroke-dashoffset:-25}}
@keyframes ov-flow-dash{to{stroke-dashoffset:-9}}
@media (prefers-reduced-motion: no-preference){
.ov-link{stroke-dasharray:22 3;animation:ov-flow 1.6s linear infinite}
.ov-link.ov-dashed{stroke-dasharray:5 4;animation-name:ov-flow-dash}
}
.ov-arrowhead{fill:var(--ink-3)}
.ov-step{font:700 12px var(--sans);fill:var(--ink)}
.ov-step-dot{fill:var(--panel);stroke:var(--ink-3)}
.ov-card{position:relative;border-radius:10px;padding:0.625rem 0.75rem;display:flex;flex-direction:column;gap:0.1875rem;background:var(--panel);border:2px solid var(--state)}
.ov-canvas .ov-card{position:absolute;width:${rem(CARD_W)};height:${rem(CARD_H)}}
.ov-card:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.ov-card header{display:flex;justify-content:space-between;gap:0.5rem;font-size:0.71875rem}
.ov-card .ov-st{font-weight:700;color:var(--state)}
.ov-card .ov-who{color:var(--ink-3)}
.ov-card h3{font-size:0.90625rem;line-height:1.25;margin:0}
.ov-card .ov-gist{margin:0;font-size:0.78125rem;line-height:1.4;color:var(--ink-2);display:-webkit-box;-webkit-line-clamp:var(--gist-lines,4);-webkit-box-orient:vertical;overflow:hidden}
.ov-canvas .ov-card>*{flex-shrink:0}
.ov-canvas .ov-card h3{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ov-card .ov-badge{align-self:flex-start;font-size:0.6875rem;font-weight:700;border:1px solid var(--rule-2);border-radius:999px;padding:0 0.5rem;color:var(--ink-2)}
.ov-card .ov-rank{position:absolute;right:0.5rem;bottom:0.375rem;font-weight:700;font-size:1.125rem;color:var(--ink-3)}
.ov-card .ov-flag{color:var(--warn);font-weight:700}
.ov-full{display:none;position:absolute;left:-2px;top:calc(100% + 4px);width:20rem;max-height:11rem;overflow:auto;z-index:4;background:var(--panel);border:1px solid var(--rule-2);border-radius:10px;padding:0.625rem 0.875rem;font-size:0.8125rem;color:var(--ink)}
.ov-hollow{background:transparent}
.ov-dash{border-style:dashed}
.ov-outlined{outline:3px solid var(--warn);outline-offset:1px}
.ov-gray{background:var(--panel-2);color:var(--ink-3)}
.ov-fold{margin-top:auto}
.ov-fold summary{cursor:pointer;font-size:0.75rem;font-weight:600;color:var(--accent)}
.ov-fold summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.ov-fold-body{position:absolute;left:-2px;width:20rem;max-height:11rem;overflow:auto;z-index:5;background:var(--panel);border:1px solid var(--rule-2);border-radius:10px;padding:0.625rem 0.875rem;font-size:0.8125rem}
.ov-up .ov-full,.ov-up .ov-fold-body{top:auto;bottom:calc(100% + 4px)}
.ov-fold-body ul{margin:0;padding-left:1.125rem}
.ov-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(14rem,1fr));gap:0.875rem}
.ov-grid .ov-card,.ov-timeline .ov-card{min-height:10rem;overflow:visible}
.ov-timeline{display:flex;gap:0.875rem;overflow-x:auto;list-style:none;margin:0;padding:0 0 0.375rem}
.ov-timeline>li{flex:0 0 14rem}
.ov-tree details{margin:0.25rem 0 0.25rem 1rem;border-left:3px solid var(--state);padding-left:0.5rem}
.ov-tree summary{cursor:pointer}
.ov-tree .ov-st{font-weight:700;color:var(--state)}
.ov-rail{background:var(--panel-2);border:1px solid var(--rule);border-radius:10px;padding:0.875rem}
.ov-rail-item{background:var(--panel);border:1px solid var(--rule);border-left:4px solid var(--rule-2);border-radius:6px;padding:0.5rem 0.625rem;margin-bottom:0.5rem;font-size:0.8125rem}
.ov-placeholder{background:var(--panel-2);border:1px dashed var(--rule-2);border-radius:10px;padding:0.75rem 1rem;color:var(--ink-3);margin-bottom:0.5rem}
.ov-explain{margin:0 0 0.75rem;max-width:48rem}
.ov-own-explain{margin:0 0 1.125rem}
.ov-diagram{margin:0;background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:1rem 1.125rem}
.ov-diagram figcaption{font-weight:600;margin:0 0 0.625rem}
.ov-diagram svg{display:block;max-width:none}
.ov-dg-node rect{fill:var(--panel-2);stroke:var(--accent-line);stroke-width:1.5}
.ov-dg-label{font:600 13px var(--sans);fill:var(--ink)}
.ov-dg-detail{font:11.5px var(--sans);fill:var(--ink-2)}
.ov-dg-arrow-label{font:11px var(--sans);fill:var(--ink-2);paint-order:stroke;stroke:var(--panel);stroke-width:4px}
.ov-dg-band rect{fill:var(--bg);stroke:var(--rule)}
.ov-dg-band-label{font:700 12px var(--sans);fill:var(--ink-2)}
.ov-dg-line{stroke:var(--rule-2);stroke-width:3}
.ov-dg-dot{fill:var(--accent);stroke:var(--panel);stroke-width:2}
.ov-glossary{margin:0;display:grid;gap:0.5rem}
.ov-glossary>div{background:var(--panel);border:1px solid var(--rule);border-radius:8px;padding:0.5rem 0.75rem}
.ov-glossary dt{font-weight:700}
.ov-glossary dd{margin:0.125rem 0 0;color:var(--ink-2)}
.ov-freehand{margin:0 0 1.125rem;background:var(--panel);border:1px solid var(--rule);border-radius:10px;padding:1rem}
.ov-freehand figcaption{font-weight:600;margin:0 0 0.5rem}
.ov-freehand svg{max-width:100%;height:auto}
.ov-stamp{margin-top:1.625rem;border-top:1px solid var(--rule);padding-top:0.75rem;font-size:0.78125rem;color:var(--ink-3);display:grid;gap:0.1875rem}
.ov-stamp b{color:var(--ink-2)}
@media (hover:hover){.ov-card:hover .ov-full{display:block}}
.ov-card:focus .ov-full{display:block}
@media (max-width:68rem){.ov-main{grid-template-columns:minmax(0,1fr)}}
@media print{
:root,html:has(#ov-flip:checked),html:not(:has(#ov-flip:checked)){${light}}
.ov-flip-label{display:none}
.ov-eyebrow{padding-right:0}
.ov-pin{position:static;margin:0 0 1.125rem;padding:0}
.ov-tabs{display:none}
.ov-tabpanel{display:block!important}
.ov-link{animation:none!important}
.ov-link:not(.ov-dashed){stroke-dasharray:none!important}
.ov-main{grid-template-columns:minmax(0,1fr)}
.ov-scroll{overflow:visible}
.ov-full,.ov-fold-body{display:none}
}
${tabCss(tabIds)}
`.trim();
}

/* ------------------------------------------------------------------ blocks */

const BANNER_WORDS = { summary: "Summary", destination: "Destination", change: "What changed", report: "Report", "not-proven": "Not proven" };

export function bannerBlock(banner) {
  if (!banner) return "";
  const detail = banner.detail ? `<p class="ov-detail">${esc(banner.detail)}</p>` : "";
  return `<section class="ov-block ov-banner ov-banner-${esc(banner.kind)}"${tag("banner", `banner:${banner.kind}`)}><p class="ov-label">${esc(BANNER_WORDS[banner.kind] || banner.kind)}</p><p>${esc(banner.text)}</p>${detail}</section>`;
}

export function progressBlock(progress) {
  if (!progress) return "";
  const pct = Math.max(0, Math.min(1, progress.phase / progress.of)) * 200;
  const label = `Phase ${progress.phase} of ${progress.of}: ${progress.name}`;
  return `<section class="ov-block ov-panel ov-progress"${tag("progress", `phase-${progress.phase}`)}><p><b>${esc(label)}</b></p><svg viewBox="0 0 200 12" preserveAspectRatio="none" role="img"><title>${esc(label)}</title><rect class="ov-track" x="0.5" y="0.5" width="199" height="11" rx="5.5"/><rect class="ov-fill-on" x="0.5" y="0.5" width="${Math.max(0, pct - 1).toFixed(1)}" height="11" rx="5.5"/></svg></section>`;
}

function gaugeHtml(g, i) {
  const meets = g.score >= g.bar;
  const width = g.of > 0 ? (g.score / g.of) * 200 : 0;
  const mark = g.of > 0 ? (g.bar / g.of) * 200 : 0;
  const verdict = meets ? "meets the bar" : "below the bar";
  const label = `${g.label}: ${g.score} of ${g.of}, ${verdict} (${g.bar})`;
  return `<div class="ov-gauge ${meets ? "ov-meets" : "ov-below"}"${tag("gauge", `gauge:${i + 1}`)}><div class="ov-gauge-top"><b>${esc(g.label)}</b><span>${esc(`${g.score} of ${g.of}`)}</span></div><svg viewBox="0 0 200 12" preserveAspectRatio="none" role="img"><title>${esc(label)}</title><rect class="ov-track" x="0.5" y="0.5" width="199" height="11" rx="5.5"/><rect class="${meets ? "ov-fill-ok" : "ov-fill-low"}" x="0.5" y="0.5" width="${Math.max(0, width - 1).toFixed(1)}" height="11" rx="5.5"/><line class="ov-mark" x1="${mark.toFixed(1)}" y1="0" x2="${mark.toFixed(1)}" y2="12"/></svg><span class="ov-verdict"><span aria-hidden="true">${meets ? "✓" : "⚠"}</span> ${verdict}</span></div>`;
}

export function gaugesBlock(gauges) {
  if (!gauges || !gauges.length) return "";
  return `<section class="ov-block ov-panel"><h2>Confidence</h2><div class="ov-gauges">${gauges.map(gaugeHtml).join("")}</div></section>`;
}

export function warningsBlock(warnings) {
  if (!warnings || !warnings.length) return "";
  const items = warnings.map((w, i) => `<div class="ov-warning"${tag("warning", `warning:${i + 1}`)}><span class="ov-icon" aria-hidden="true">⚠</span><p>${esc(w.text)}</p></div>`).join("");
  return `<section class="ov-block ov-panel"><h2>Worth a look</h2><div class="ov-warnings">${items}</div></section>`;
}

/**
 * One card: state icon and word, who, title, the gist clamped to four lines
 * (the full gist on hover and focus), badge, rank, the warning flag and the
 * fold. `opts.style` places it; `opts.warned` adds the warning flag; `opts.up`
 * opens its hover text and fold above it.
 */
export function cardHtml(card, opts = {}) {
  const st = STATES[card.state] || STATES.info;
  const looks = ["ov-card"];
  if (st.look === "hollow") looks.push("ov-hollow");
  if (st.look === "gray") looks.push("ov-gray");
  if (card.dashed || st.look === "dashed") looks.push("ov-dash");
  if (card.outlined || st.look === "outlined") looks.push("ov-outlined");
  if (opts.up) looks.push("ov-up");
  const word = st.word ? ` ${esc(st.word)}` : "";
  const flag = opts.warned ? `<span class="ov-flag" title="Worth a look"><span aria-hidden="true">⚠</span><span class="ov-sr">Worth a look</span></span>` : "";
  const who = card.who ? `<span class="ov-who">${esc(card.who)}</span>` : "";
  // A placed card clamps its title and gist, so its hover text carries both
  // whole: no clamp hides text the page cannot show.
  const full = opts.style ? `<b>${esc(card.title)}</b>${card.gist ? `<br>${esc(card.gist)}` : ""}` : card.gist ? esc(card.gist) : "";
  const gist = `${card.gist ? `<p class="ov-gist">${esc(card.gist)}</p>` : ""}${full ? `<div class="ov-full" aria-hidden="true">${full}</div>` : ""}`;
  const badge = card.badge ? `<span class="ov-badge">${esc(card.badge)}</span>` : "";
  const rank = Number.isInteger(card.rank) ? `<span class="ov-rank" aria-label="Rank ${card.rank}">${card.rank}</span>` : "";
  const fold = card.fold
    ? `<details class="ov-fold"><summary>${esc(card.fold.title)}</summary><div class="ov-fold-body"><ul>${card.fold.items.map((it) => `<li>${esc(it)}</li>`).join("")}</ul></div></details>`
    : "";
  // A placed card has a fixed height and a title of up to two lines: four gist
  // lines fit beside neither a badge nor a fold, three beside one, two beside both.
  const extras = (card.badge ? 1 : 0) + (card.fold ? 1 : 0);
  const lines = opts.style && extras ? `;--gist-lines:${4 - extras}` : "";
  const style = attr("style", `${opts.style ? `${opts.style};` : ""}--state:var(${st.color})${lines}`);
  const label = `${card.title}${st.word ? `: ${st.word}` : ""}`;
  return `<article class="${looks.join(" ")}"${style} tabindex="0"${attr("aria-label", label)}${tag("card", card.src)}${attr("data-ov-id", card.id)}${attr("data-state", card.state)}><header><span class="ov-st"><span aria-hidden="true">${st.icon}</span>${word}${flag}</span>${who}</header><h3>${esc(card.title)}</h3>${gist}${badge}${rank}${fold}</article>`;
}

// Room a card's hover text or fold needs below (or above) it, in layout px
// (16 to a rem): the popovers' 11rem max-height plus their 4 px gap.
const POPOVER_ROOM = 184;

const LINK_WORDS = { unblocks: "unblocks", calls: "calls", "changes-with": "changes with", "fails-to": "fails to", "blocked-by": "is blocked by" };

export function flowBlock(cards, links = [], lanes, warned = new Set()) {
  if (!cards || !cards.length) return "";
  const lay = layoutFlow({ cards, links, lanes });
  const byId = new Map(cards.map((c) => [c.id, c]));
  const sentence = (a) => `${byId.get(a.from).title} ${LINK_WORDS[a.kind] || a.kind} ${byId.get(a.to).title}.`;
  const desc = lay.arrows.length ? lay.arrows.map(sentence).join(" ") : "No links between the cards.";
  const linkOf = new Map(links.map((l) => [`${l.from}>${l.to}`, l]));
  const paths = lay.arrows
    .map((a) => {
      const l = linkOf.get(`${a.from}>${a.to}`) || {};
      const cls = `ov-link ov-link-${a.kind}${a.dashed ? " ov-dashed" : ""}`;
      const title = l.label ? `${sentence(a)} ${l.label}` : sentence(a);
      const step = Number.isInteger(l.step)
        ? `<g aria-hidden="true"><circle class="ov-step-dot" cx="${a.mid.x}" cy="${a.mid.y}" r="10"/><text class="ov-step" x="${a.mid.x}" y="${a.mid.y}" text-anchor="middle" dominant-baseline="central">${l.step}</text></g>`
        : "";
      return `<path class="${cls}" d="${a.d}" marker-end="url(#ov-arrow)"${tag("link", `${a.from}>${a.to}`)}><title>${esc(title)}</title></path>${step}`;
    })
    .join("");
  // The scroll box clips anything below the canvas, so a card's hover text and
  // fold open above it when there is no room below, and the canvas grows when
  // there is room on neither side.
  let extra = 0;
  const placed = cards
    .map((c) => {
      const b = lay.boxes[c.id];
      const below = lay.height - (b.y + CARD_H);
      const up = below < POPOVER_ROOM && b.y >= POPOVER_ROOM;
      if (below < POPOVER_ROOM && !up) extra = Math.max(extra, POPOVER_ROOM - below);
      return cardHtml(c, { style: `left:${rem(b.x)};top:${rem(b.y)}`, warned: warned.has(c.id), up });
    })
    .join("");
  return `<section class="ov-block ov-flowbox"><h2>How it connects</h2><div class="ov-scroll" data-ov-flow><div class="ov-canvas" style="width:${rem(lay.width)};height:${rem(lay.height + extra)}"><svg viewBox="0 0 ${lay.width} ${lay.height}" style="width:${rem(lay.width)};height:${rem(lay.height)}" role="img"><title>How the cards connect</title><desc>${esc(desc)}</desc><defs><marker id="ov-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="ov-arrowhead" d="M0,0 L10,5 L0,10 z"/></marker></defs>${paths}</svg>${placed}</div></div></section>`;
}

export function gridBlock(cards, warned = new Set()) {
  if (!cards || !cards.length) return "";
  return `<section class="ov-block"><div class="ov-grid">${cards.map((c) => cardHtml(c, { warned: warned.has(c.id) })).join("")}</div></section>`;
}

export function timelineBlock(cards, warned = new Set()) {
  if (!cards || !cards.length) return "";
  return `<section class="ov-block"><ol class="ov-timeline">${cards.map((c) => `<li>${cardHtml(c, { warned: warned.has(c.id) })}</li>`).join("")}</ol></section>`;
}

export function treeBlock(cards) {
  if (!cards || !cards.length) return "";
  const node = (c) => {
    const st = STATES[c.state] || STATES.info;
    const items = c.fold ? `<p>${esc(c.fold.title)}</p><ul>${c.fold.items.map((it) => `<li>${esc(it)}</li>`).join("")}</ul>` : "";
    const gist = c.gist ? `<p>${esc(c.gist)}</p>` : "";
    return `<details style="--state:var(${st.color})"${tag("card", c.src)}${attr("data-ov-id", c.id)}><summary><span class="ov-st"><span aria-hidden="true">${st.icon}</span>${st.word ? ` ${esc(st.word)}` : ""}</span> ${esc(c.title)}</summary>${gist}${items}</details>`;
  };
  return `<section class="ov-block ov-panel ov-tree">${cards.map(node).join("")}</section>`;
}

export function railBlock(rail) {
  if (!rail || !rail.length) return "";
  return `<aside class="ov-block ov-rail"><h2>Out of scope</h2>${rail.map((r, i) => `<div class="ov-rail-item"${tag("rail", `rail:${i + 1}`)}>${esc(r)}</div>`).join("")}</aside>`;
}

const humanize = (id) => {
  const s = String(id).replace(/-/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export function sectionsBlock(sections) {
  const waiting = (sections || []).filter((s) => s.state === "not-reached");
  if (!waiting.length) return "";
  return `<section class="ov-block">${waiting.map((s) => `<div class="ov-placeholder"${tag("placeholder", `section:${s.id}`)}>${esc(`${humanize(s.id)}: comes in ${s.fillsIn || "a later step"}`)}</div>`).join("")}</section>`;
}

/**
 * The standard blocks for whichever fields the data holds, in page order: the
 * stub pictures draw this, and a picture module may start from it.
 */
export function defaultBlocks(data) {
  const out = [];
  if (data.banner) out.push("banner");
  if (data.progress) out.push("progress");
  if (data.gauges && data.gauges.length) out.push("gauges");
  if (data.warnings && data.warnings.length) out.push("warnings");
  const cards = data.cards && data.cards.length ? (data.links && data.links.length ? "flow" : "grid") : null;
  const rail = data.rail && data.rail.length ? "rail" : null;
  // The Out of scope rail stands right of the cards when both are drawn.
  if (cards && rail) out.push({ row: [cards, rail] });
  else if (cards || rail) out.push(cards || rail);
  if (data.sections && data.sections.length) out.push("sections");
  return out;
}

/** One block entry (a standard name, a row, or a picture's own block) as HTML. */
export function renderBlock(entry, data) {
  if (entry && typeof entry === "object" && "block" in entry && "tab" in entry) return renderBlock(entry.block, data);
  const warned = new Set((data.warnings || []).filter((w) => w.on).map((w) => w.on));
  if (typeof entry === "string") {
    switch (entry) {
      case "banner":
        return bannerBlock(data.banner);
      case "progress":
        return progressBlock(data.progress);
      case "gauges":
        return gaugesBlock(data.gauges);
      case "warnings":
        return warningsBlock(data.warnings);
      case "flow":
        return flowBlock(data.cards, data.links, data.lanes, warned);
      case "grid":
        return gridBlock(data.cards, warned);
      case "timeline":
        return timelineBlock(data.cards, warned);
      case "tree":
        return treeBlock(data.cards);
      case "rail":
        return railBlock(data.rail);
      case "sections":
        return sectionsBlock(data.sections);
      default:
        throw new Error(`Unknown block "${entry}".`);
    }
  }
  if (entry && Array.isArray(entry.row)) {
    const parts = entry.row.map((e) => renderBlock(e, data)).filter(Boolean);
    // A block with the rail last: the rail is a narrow column right of it (.ov-main).
    const main = entry.row.length === 2 && entry.row[1] === "rail" && parts.length === 2;
    return parts.length ? `<div class="${main ? "ov-main" : "ov-row"}">${parts.join("")}</div>` : "";
  }
  if (entry && typeof entry.kind === "string" && typeof entry.html === "string") {
    return `<section class="ov-block ov-own-${esc(entry.kind)}">${entry.html}</section>`;
  }
  throw new Error(`A block entry must be a name, { row }, or { kind, html }.`);
}

/**
 * The blocks gathered onto their tabs: [{ tab, html }] in the picture's tab
 * order, tabs with no html left out. An entry with no tab, or one the picture
 * does not list, goes on the first tab.
 */
export function groupByTab(blocks, tabs, data) {
  const list = tabs && tabs.length ? tabs : [SOLO_TAB];
  for (const t of list) if (!TAB_ID_RE.test(t.id)) throw new Error(`A tab id must match ${TAB_ID_RE}, got "${t.id}".`);
  const html = new Map(list.map((t) => [t.id, []]));
  for (const b of blocks) {
    const wanted = b && typeof b === "object" && "block" in b ? b.tab : undefined;
    const id = html.has(wanted) ? wanted : list[0].id;
    const h = renderBlock(b, data);
    if (h) html.get(id).push(h);
  }
  return list.map((tab) => ({ tab, html: html.get(tab.id).join("\n") })).filter((g) => g.html);
}

/**
 * The explanatory blocks every picture shares, as { tab, block } entries: each
 * tab's explain paragraphs (one block per tab, numbered explain:<n> in data
 * order), then each diagram, then the glossary on the glossary tab. The page
 * puts these before the picture's own blocks, so explanations lead their tab.
 */
export function sharedBlocks(data) {
  const out = [];
  const paras = new Map();
  (data.explain || []).forEach((e, i) => {
    if (!paras.has(e.tab)) paras.set(e.tab, []);
    paras.get(e.tab).push(`<p class="ov-explain"${tag("para", `explain:${i + 1}`)}>${esc(e.text)}</p>`);
  });
  for (const [tab, list] of paras) out.push({ tab, block: { kind: "explain", html: list.join("") } });
  for (const d of data.diagrams || []) out.push({ tab: d.tab, block: { kind: "diagram", html: diagramBlock(d) } });
  const terms = data.glossary || [];
  if (terms.length) {
    const items = terms.map((g, i) => `<div${tag("term", `term:${i + 1}`)}><dt>${esc(g.term)}</dt><dd>${esc(g.means)}</dd></div>`).join("");
    out.push({ tab: GLOSSARY_TAB.id, block: { kind: "glossary", html: `<dl class="ov-glossary">${items}</dl>` } });
  }
  return out;
}

/** Each freehand drawing as a { tab, block } entry on its tab (the picture's first tab when it names none). */
function freehandBlocks(data) {
  return freehandList(data)
    .map((f, i) => ({ tab: f.tab, html: freehandBlock(f, i + 1) }))
    .filter((x) => x.html)
    .map((x) => ({ tab: x.tab, block: { kind: "freehand", html: x.html } }));
}

/** The progress ring: a track and an arc for done of `of`, with its number and label beside it. */
export function ringBlock(ring) {
  if (!ring || !(ring.of > 0)) return "";
  const frac = Math.max(0, Math.min(1, ring.done / ring.of));
  const number = ring.of === 100 ? `${Math.round(ring.done)}%` : `${ring.done} of ${ring.of}`;
  const label = `${ring.label}: ${number}`;
  const arc = (frac * RING_C).toFixed(1);
  return `<div class="ov-ring"${tag("ring", "ring")}><svg viewBox="0 0 56 56" role="img"><title>${esc(label)}</title><circle class="ov-ring-track" cx="28" cy="28" r="${RING_R}"/><circle class="ov-ring-arc" cx="28" cy="28" r="${RING_R}" transform="rotate(-90 28 28)" stroke-dasharray="${arc} ${RING_C.toFixed(1)}"/></svg><div class="ov-ring-text"><b>${esc(number)}</b><span>${esc(ring.label)}</span></div></div>`;
}

/* --------------------------------------------------------------- freehand */

const MAX_SVG = 65536;
// Dropped with everything inside them.
const DROP_WHOLE = new Set(["script", "foreignobject", "iframe", "object", "embed", "audio", "video", "form", "math", "template", "noscript"]);
// The SVG elements a freehand drawing may use. Any other tag (an HTML <p>,
// <div> or <plaintext> would break out of the SVG and swallow the page) is
// dropped as a tag, its text kept.
const SVG_ELEMENTS = new Set([
  "svg", "g", "defs", "symbol", "use", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "textpath", "title", "desc", "marker", "lineargradient", "radialgradient", "stop",
  "pattern", "clippath", "mask", "filter", "a", "animate", "animatetransform", "animatemotion", "mpath", "set",
  "feblend", "fecolormatrix", "fecomponenttransfer", "fecomposite", "feconvolvematrix", "fediffuselighting",
  "fedisplacementmap", "fedistantlight", "fedropshadow", "feflood", "fefunca", "fefuncb", "fefuncg", "fefuncr",
  "fegaussianblur", "femerge", "femergenode", "femorphology", "feoffset", "fepointlight", "fespecularlighting",
  "fespotlight", "fetile", "feturbulence",
]);
// An animation that sets a link or a handler could give an <a> an outside address.
const ANIMATIONS = new Set(["animate", "animatetransform", "animatemotion", "set"]);
const LINK_ATTRS = new Set(["href", "xlink:href", "src"]);
const aimsAtLink = (attrs) =>
  attrs.some(([an, v]) => an.toLowerCase() === "attributename" && v !== null && (LINK_ATTRS.has(v.trim().toLowerCase()) || /^on/i.test(v.trim())));
const NAME_RE = /^[a-zA-Z_][-a-zA-Z0-9_:.]*$/;
const badCss = (text) => /url\(|@import|expression\(|image-set\(|\\/i.test(text);

/** Read one tag starting at `i` (the "<"). Returns { end, name, closing, selfClosing, attrs } or null. */
function readTag(s, i) {
  let j = i + 1;
  const closing = s[j] === "/";
  if (closing) j++;
  const m = /^[a-zA-Z][-a-zA-Z0-9_:.]*/.exec(s.slice(j, j + 64));
  if (!m) return null;
  const name = m[0];
  j += name.length;
  const attrs = [];
  for (;;) {
    while (j < s.length && /\s/.test(s[j])) j++;
    if (j >= s.length) return { end: s.length, name, closing, selfClosing: false, attrs };
    if (s[j] === ">") return { end: j + 1, name, closing, selfClosing: false, attrs };
    if (s[j] === "/" && s[j + 1] === ">") return { end: j + 2, name, closing, selfClosing: true, attrs };
    let k = j;
    while (k < s.length && !/[\s=>]/.test(s[k]) && !(s[k] === "/" && s[k + 1] === ">")) k++;
    const an = s.slice(j, k);
    j = k;
    while (j < s.length && /\s/.test(s[j])) j++;
    let value = null;
    if (s[j] === "=") {
      j++;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '"' || s[j] === "'") {
        const q = s[j];
        const close = s.indexOf(q, j + 1);
        const stop = close === -1 ? s.length : close;
        value = s.slice(j + 1, stop);
        j = stop + 1;
      } else {
        let k2 = j;
        while (k2 < s.length && !/[\s>]/.test(s[k2])) k2++;
        value = s.slice(j, k2);
        j = k2;
      }
    }
    if (an) attrs.push([an, value]);
    else j++;
  }
}

/** Index just past `closer` (case-insensitive) from `from`, or the end of the text. */
function skipPast(s, from, closer) {
  const at = s.toLowerCase().indexOf(closer.toLowerCase(), from);
  return at === -1 ? s.length : at + closer.length;
}

// "&" is escaped too, so the browser reads exactly the value the checks saw:
// an entity such as &#104;ref would otherwise decode to href after the check.
// The five XML entities stay as written (well-formed SVG spells "&" as &amp;):
// they decode only to & < > " ', which cannot spell a name, url( or a handler.
const XML_ENTITY = /^&(amp|lt|gt|quot|apos);/;
const cleanValue = (v) =>
  String(v).replace(/[&<>"']/g, (c, at, str) => (c === "&" && XML_ENTITY.test(str.slice(at)) ? c : ESCAPES[c]));

/**
 * Clean a freehand SVG with a small tag tokenizer (no regex over the whole
 * document). Returns { svg, problems }; with problems, svg is "".
 */
export function sanitizeSvg(svg) {
  const text = String(svg ?? "");
  if (Buffer.byteLength(text, "utf8") > MAX_SVG) return { svg: "", problems: [`The freehand SVG is over ${MAX_SVG} bytes.`] };
  if (!/^\s*<svg[\s>/]/i.test(text)) return { svg: "", problems: ["The freehand SVG must start with <svg."] };
  const s = text.replace(/^\s+/, "");
  let out = "";
  let i = 0;
  let svgDepth = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      out += s.slice(i).replace(/>/g, "&gt;");
      break;
    }
    out += s.slice(i, lt).replace(/>/g, "&gt;");
    if (s.startsWith("<!--", lt)) {
      i = skipPast(s, lt + 4, "-->");
      continue;
    }
    if (s.startsWith("<![CDATA[", lt)) {
      i = skipPast(s, lt + 9, "]]>");
      continue;
    }
    if (s.startsWith("<!", lt)) {
      // DOCTYPE, ENTITY and the like: to the next ">" outside quotes and brackets.
      let j = lt + 2;
      let q = null;
      let depth = 0;
      while (j < s.length) {
        const c = s[j];
        if (q) {
          if (c === q) q = null;
        } else if (c === '"' || c === "'") q = c;
        else if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (s.startsWith("<?", lt)) {
      i = skipPast(s, lt + 2, "?>");
      continue;
    }
    const t = readTag(s, lt);
    if (!t) {
      out += "&lt;";
      i = lt + 1;
      continue;
    }
    i = t.end;
    const lower = t.name.toLowerCase();
    if (DROP_WHOLE.has(lower) || (ANIMATIONS.has(lower) && !t.closing && aimsAtLink(t.attrs))) {
      if (!t.closing && !t.selfClosing) {
        const close = s.toLowerCase().indexOf(`</${lower}`, i);
        const gt = close === -1 ? -1 : s.indexOf(">", close);
        i = gt === -1 ? s.length : gt + 1;
      }
      continue;
    }
    if (lower === "style") {
      if (t.closing || t.selfClosing) continue;
      const close = s.toLowerCase().indexOf("</style", i);
      const body = s.slice(i, close === -1 ? s.length : close);
      const after = close === -1 ? s.length : (s.indexOf(">", close) === -1 ? s.length : s.indexOf(">", close) + 1);
      // An SVG <style> decodes entities (u&#114;l( reads as url(), so any "&" refuses it.
      if (!badCss(body) && !/[<&]/.test(body)) out += `<style>${body}</style>`;
      i = after;
      continue;
    }
    if (lower === "title" || lower === "desc") {
      // Text only: the HTML parser treats SVG title and desc as HTML inside, so
      // an unclosed tag there (or a nested <title>, read as RCDATA) would
      // swallow the rest of the page.
      if (t.closing || t.selfClosing) continue;
      const close = s.toLowerCase().indexOf(`</${lower}`, i);
      const inner = s.slice(i, close === -1 ? s.length : close).replace(/<[^>]*>?/g, "").replace(/>/g, "&gt;");
      out += `<${lower}>${inner}</${lower}>`;
      const gt = close === -1 ? -1 : s.indexOf(">", close);
      i = gt === -1 ? s.length : gt + 1;
      continue;
    }
    if (!SVG_ELEMENTS.has(lower)) continue;
    if (t.closing) {
      out += `</${t.name}>`;
      if (lower === "svg") {
        svgDepth--;
        if (svgDepth <= 0) break;
      }
      continue;
    }
    const kept = [];
    for (const [an, value] of t.attrs) {
      const n = an.toLowerCase();
      if (!NAME_RE.test(an)) continue;
      if (n.startsWith("on")) continue;
      if (LINK_ATTRS.has(n) && !(value !== null && value.trim().startsWith("#"))) continue;
      if (n === "style" && value !== null && badCss(value)) continue;
      kept.push(value === null ? ` ${an}` : ` ${an}="${cleanValue(value)}"`);
    }
    out += `<${t.name}${kept.join("")}${t.selfClosing ? "/>" : ">"}`;
    if (lower === "svg" && !t.selfClosing) svgDepth++;
    if (lower === "svg" && t.selfClosing && svgDepth === 0) break;
  }
  // An unclosed root: close it, so nothing after the figure lands inside it.
  while (svgDepth-- > 0) out += "</svg>";
  return { svg: out, problems: [] };
}

/** The data's freehand drawings as a list: one object (the first form) is a list of one. */
export function freehandList(data) {
  const f = data && data.freehand;
  if (Array.isArray(f)) return f.filter((x) => x && typeof x === "object");
  return f && typeof f === "object" ? [f] : [];
}

/**
 * One freehand slot: the cleaned SVG in a figure, with the data's title and
 * desc as its accessible name. `n` (1-based) numbers its tag, freehand:<n>;
 * each slot ends with its own end marker, so the check knows its range.
 */
export function freehandBlock(freehand, n = 1) {
  if (!freehand) return "";
  const { svg } = sanitizeSvg(freehand.svg);
  if (!svg) return "";
  const named = `<title>${esc(freehand.title)}</title><desc>${esc(freehand.desc)}</desc>`;
  const inner = svg.replace(/^<svg\b([^>]*?)(\/?)>/i, (m, attrs, self) => {
    const a = /\brole=/.test(attrs) ? attrs : `${attrs} role="img"`;
    return self ? `<svg${a}>${named}</svg>` : `<svg${a}>${named}`;
  });
  return `<figure class="ov-freehand"${tag("freehand", `freehand:${n}`)}><figcaption>${esc(freehand.title)}</figcaption>${inner}</figure><!--/ov-freehand-->`;
}

/* ------------------------------------------------------ gap banner, stamp */

export function gapBanner(gaps) {
  if (!gaps || !gaps.length) return "";
  return `<section class="ov-gaps" role="note"${tag("gap-banner", "gaps")}><p><span aria-hidden="true">⚠</span> This picture has ${words(gaps.length, "gap", "gaps")} the check found:</p><ul>${gaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul></section>`;
}

/**
 * The footer: when it was drawn, each source with its last saved time, and
 * the check's result. `sources` is [{ path, mtime }] with path relative to
 * the project root. `gaps` is a list or a count.
 */
export function footerStamp({ drawn, sources = [], gaps = [], fromConversation = false }) {
  const n = Array.isArray(gaps) ? gaps.length : Number(gaps) || 0;
  const lines = [`<span><b>Drawn</b> ${esc(stamp(drawn))}</span>`];
  if (fromConversation || !sources.length) lines.push(`<span>Drawn from the conversation</span>`);
  else for (const s of sources) lines.push(`<span>${esc(`${s.path}, last saved ${stamp(s.mtime)}`)}</span>`);
  lines.push(`<span><b>Check:</b> ${n ? esc(words(n, "gap", "gaps")) : "passed"}</span>`);
  return `<footer class="ov-stamp"${tag("stamp", "stamp")}>${lines.join("")}</footer>`;
}

/* -------------------------------------------------------------------- page */

const PICTURE_WORDS = { map: "Pathfinder map", plan: "Plan", build: "Build", "xray-explain": "X-ray answer", "xray-spots": "X-ray rough spots", diagnose: "Diagnosis" };

/**
 * The whole page. `blocks` is the picture module's ordered list; `stamp` is
 * { drawn, sources, fromConversation }; `gaps` the check's list (the banner
 * and the stamp's count).
 */
export function renderPage({ data, blocks, stamp: st = {}, gaps = [], entry, model }) {
  const groups = groupByTab([...sharedBlocks(data), ...blocks, ...freehandBlocks(data)], entry && entry.tabs, data);
  const multi = groups.length > 1;
  const ids = groups.map((g) => g.tab.id);
  const ring = ringBlock(entry && typeof entry.ring === "function" ? entry.ring(data, model) : null);
  const radios = multi ? groups.map((g, i) => `<input type="radio" name="ov-tab" id="ov-tab-${g.tab.id}" class="ov-sr"${i === 0 ? " checked" : ""}>`).join("") : "";
  const strip = multi ? `<nav class="ov-tabs" aria-label="Sections">${groups.map((g) => `<label for="ov-tab-${g.tab.id}">${esc(g.tab.label)}</label>`).join("")}</nav>` : "";
  const panels = groups.map((g) => `<section class="ov-tabpanel" id="ov-panel-${g.tab.id}">\n${g.html}\n</section>`).join("\n");
  const note = data.note ? `<p class="ov-note">Asked to stress: ${esc(data.note)}</p>` : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(data.title)}</title>
<style>
${pageCss(multi ? ids : [])}
</style>
</head>
<body>
<input type="checkbox" id="ov-flip" class="ov-sr"><label for="ov-flip" class="ov-flip-label">Switch light or dark</label>
${radios}
<div class="ov-wrap${multi ? " ov-multi" : ""}">
${gapBanner(gaps)}
<p class="ov-eyebrow">Plan2Code · Visual overview · ${esc(PICTURE_WORDS[data.picture] || data.picture)}</p>
<div class="ov-pin"><header class="ov-head"><h1>${esc(data.title)}</h1>${ring}</header>${strip}</div>
${note}
${panels}
${footerStamp({ drawn: st.drawn, sources: st.sources || [], gaps, fromConversation: st.fromConversation })}
</div>
</body>
</html>
`;
}

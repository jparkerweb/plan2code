// The first screen: what needs the person, then one row for each project.
import { h } from '../dom.js';
import { askStop } from './run.js';

const PAUSES = [
  ['day', 'A day'],
  ['week', 'A week'],
  ['untilResumed', 'Until turned back on'],
];

/** Run a call, then show what is true now. */
async function then(app, work) {
  const done = await app.call(work);
  await app.reload();
  return done;
}

function askPause(app) {
  let hours = 3;
  const pause = (length, count) => {
    app.close();
    void then(app, () => app.api.pause(length, count));
  };
  app.ask(() => [
    h('h2', { id: 'dialog-title' }, 'Pause XSI'),
    h(
      'div',
      { className: 'row' },
      h('label', {}, h('span', {}, 'Hours'), h('input', { type: 'number', id: 'pause-hours', min: 1, value: hours, oninput: (e) => (hours = Number(e.target.value)) })),
      h('button', { type: 'button', id: 'pause-hours-go', className: 'btn', onclick: () => pause('hours', Math.max(1, Math.round(hours) || 1)) }, 'A few hours'),
    ),
    PAUSES.map(([length, label]) => h('button', { type: 'button', id: `pause-${length}`, className: 'btn', onclick: () => pause(length) }, label)),
    h('button', { type: 'button', id: 'pause-cancel', className: 'btn quiet', onclick: () => app.close() }, 'Cancel'),
  ]);
}

function acts(app, need, i) {
  const { kind, project, run } = need;
  const button = (label, act, extra = '') =>
    h('button', { type: 'button', id: `need-${kind}-${project}-${run ?? i}${extra}`, className: 'btn', 'aria-label': `${label}: ${project}${run == null ? '' : `, run ${run}`}`, onclick: act }, label);
  const go = (label, page, at = null) => button(label, () => app.go(page, project, at));
  switch (kind) {
    case 'judge':
      return go('Judge it', 'judge', run);
    case 'outside':
      return go('Look', 'judge', run);
    case 'askInMain':
      return [
        button('Yes, it is in main', () => then(app, () => app.api.answerInMain(project, run, true)), '-yes'),
        button('No, it is not', () => then(app, () => app.api.answerInMain(project, run, false)), '-no'),
      ];
    case 'aside':
      return go('See them', 'kept');
    case 'setupFailed':
    case 'agentTest':
      return go('Open setup', 'steps');
    case 'stoppedAnswer':
      return button('Answer', () => askStop(app, project));
    case 'carryLater':
      return button('Carry on', () => then(app, () => app.api.carryOn(project)));
    default:
      return go('Open the log', 'log');
  }
}

async function runNow(app, name, yes) {
  const draft = app.draft(name);
  const answer = await then(app, () => app.api.runNow(name, yes));
  if (!answer) return;
  if (answer.result === 'ask') {
    app.confirm(`Run ${name} now?`, [answer.words], 'Yes, run it', () => void runNow(app, name, true), 'No');
    return;
  }
  draft.runWords = answer.words;
  app.render();
}

function row(app, p) {
  const draft = app.draft(p.name);
  const facts = [p.run != null && `Run ${p.run}`, p.summaryLine ?? p.step, p.place != null && `Number ${p.place} in line`, p.nextTurn && `Next turn: ${p.nextTurn}`].filter(Boolean);
  const takeBack = async () => {
    draft.runWords = null;
    await then(app, () => app.api.takeBack(p.name));
  };
  const hide = () => {
    draft.runWords = null;
    app.render();
  };
  return h(
    'li',
    { className: 'card stack tight', id: `row-${p.name}` },
    h(
      'div',
      { className: 'top' },
      h('div', { className: 'row' }, h('button', { type: 'button', id: `open-${p.name}`, className: 'link name', onclick: () => app.go('steps', p.name) }, p.name), h('span', { className: 'chip state' }, p.state)),
      h(
        'div',
        { className: 'row' },
        (p.state === 'Running' || p.run != null) && h('button', { type: 'button', id: `watch-${p.name}`, className: 'btn', 'aria-label': `See the run of ${p.name}`, onclick: () => app.go('run', p.name) }, 'See the run'),
        p.press
          ? h('button', { type: 'button', id: `take-back-${p.name}`, className: 'btn', 'aria-label': `Take back Run now for ${p.name}`, onclick: takeBack }, 'Take it back')
          : h('button', { type: 'button', id: `run-now-${p.name}`, className: 'btn', 'aria-label': `Run ${p.name} now`, onclick: () => runNow(app, p.name, false) }, 'Run now'),
        h('label', {}, h('input', { type: 'checkbox', id: `on-${p.name}`, 'aria-label': `XSI is on for ${p.name}`, checked: p.on, onchange: (e) => then(app, () => app.api.setOn(p.name, e.target.checked)) }), h('span', {}, 'On')),
      ),
    ),
    facts.length > 0 && h('p', { className: 'sm mut' }, facts.join(' · ')),
    p.summaryLine && p.bar != null && h('div', { className: 'progress', id: `bar-${p.name}`, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(p.bar * 100), 'aria-label': p.summaryLine }, h('span', { style: `width:${p.bar * 100}%` })),
    p.why.length > 0 && h('ul', { className: 'why', 'aria-label': `Why ${p.name} waits` }, p.why.map((words) => h('li', {}, words))),
    p.skipped.map((words) => h('p', { className: 'sm mut' }, words)),
    p.agentLimit && h('p', { className: 'msg bad' }, p.agentLimit),
    h('div', { role: 'status' }, draft.runWords && h('p', { className: 'msg' }, draft.runWords, ' ', h('button', { type: 'button', id: `hide-${p.name}`, className: 'link', onclick: hide }, 'Hide'))),
  );
}

export function overviewScreen(app) {
  const { pause, needs, projects } = app.overview;
  return h(
    'div',
    { className: 'screen', id: 'overview-screen' },
    h(
      'header',
      { className: 'top' },
      h('h1', { id: 'page-title', tabindex: -1 }, 'Overview'),
      h(
        'div',
        { className: 'row' },
        pause && h('span', { className: 'msg', role: 'status' }, pause.words),
        pause
          ? h('button', { type: 'button', id: 'resume', className: 'btn pri', onclick: () => then(app, () => app.api.resume()) }, 'Resume')
          : h('button', { type: 'button', id: 'pause', className: 'btn', onclick: () => askPause(app) }, 'Pause'),
      ),
    ),
    h(
      'section',
      { className: 'card stack', id: 'needs', 'aria-label': 'What needs you' },
      h('h2', {}, 'What needs you'),
      needs.length === 0
        ? h('p', { className: 'mut' }, "You're all caught up.")
        : h(
            'ul',
            {},
            needs.map((need, i) => h('li', { className: 'item need' }, h('div', {}, h('strong', {}, need.project), h('p', { className: 'msg' }, need.words)), h('div', { className: 'row' }, acts(app, need, i)))),
          ),
    ),
    h('ul', { className: 'stack', id: 'rows', 'aria-label': 'Projects' }, projects.map((p) => row(app, p))),
  );
}

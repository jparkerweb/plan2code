// A run in progress, as a timeline: a summary line with a thin bar, the
// finished steps folded into one line, the step going on, the steps to come,
// banners for a held or ended run, and the agent's screen in a dialog.
import { h, dialogHead } from '../dom.js';

const ANSWERS = [
  ['carry-on-later', 'Carry on later', 'Waits up to 24 hours until you ask it to carry on.'],
  ['wrong-idea', 'Wrong idea', 'The idea is never tried again.'],
  ['not-now', 'Not now', 'Kept with the leftovers.'],
];
const POLL = 700;
const TRIES = 'A try is one go at a step. An earlier try did not finish, so the step started again.';

function answers(app, answered, closes) {
  return ANSWERS.map(([answer, label, means]) =>
    h(
      'div',
      { className: 'stack tight' },
      h('button', { type: 'button', id: `answer-${answer}`, className: 'btn', onclick: () => answered(answer) }, closes && answer === 'not-now' ? 'Not now (also if you close this)' : label),
      h('p', { className: 'sm mut' }, means),
    ),
  );
}

async function answer(app, name, word) {
  await app.call(() => app.api.answerStop(name, word));
  await app.reload();
}

/** The question after a stop. Closing it means Not now. */
export function askStop(app, name) {
  const answered = (word) => {
    app.close();
    void answer(app, name, word);
  };
  app.ask(
    () => [h('h2', { id: 'dialog-title' }, `The run of ${name} is stopped`), answers(app, answered, true)],
    () => void answer(app, name, 'not-now'),
  );
}

async function stop(app, name) {
  const draft = app.draft(name);
  if (draft.stopping) return;
  draft.stopping = true;
  app.render();
  const stopped = await app.call(() => app.api.stopRun(name));
  draft.stopping = false;
  if (stopped) askStop(app, name);
  else if (stopped === false) app.error('There was no run to stop.');
  await app.reload();
}

async function carryOn(app, name) {
  await app.call(() => app.api.carryOn(name));
  await app.reload();
}

function hideScreen(app) {
  app.viewer?.term.dispose();
  app.viewer = null;
  app.nodes.get('screen')?.node.remove();
  app.nodes.delete('screen');
}

async function poll(app, viewer, name, run) {
  while (app.viewer === viewer) {
    let read;
    try {
      read = await app.api.screen(name, run, viewer.step, viewer.from);
    } catch (words) {
      app.error(words);
      return;
    }
    if (app.viewer !== viewer) return;
    viewer.term.write(new Uint8Array(read.bytes));
    viewer.from = read.next;
    if (!read.live && !read.bytes.length) return;
    // A finished screen is read to its end at once.
    if (read.live) await new Promise((done) => setTimeout(done, POLL));
  }
}

function showScreen(app, name, run, step, label) {
  if (!window.Terminal) return app.error('The screen viewer did not load.');
  app.viewer?.term.dispose();
  // The kept slot is only filled when empty, so the old screen has to leave it.
  app.nodes.get('screen')?.node.remove();
  const term = new window.Terminal({ disableStdin: true, cols: 120, rows: 40 });
  // No key is the terminal's: Tab leaves it, and nothing is ever sent.
  term.attachCustomKeyEventHandler(() => false);
  const scroll = { PageUp: -20, PageDown: 20, ArrowUp: -1, ArrowDown: 1 };
  const node = h('div', {
    className: 'term',
    tabindex: 0,
    role: 'region',
    'aria-label': `The agent’s screen, ${label}, to read only`,
    onkeydown: (e) => {
      if (!(e.key in scroll)) return;
      e.preventDefault();
      term.scrollLines(scroll[e.key]);
    },
  });
  const viewer = { step, label, term, from: 0 };
  app.viewer = viewer;
  let opened = false;
  app.nodes.set('screen', {
    node,
    attached: () => {
      if (opened) return;
      opened = true;
      term.open(node);
      if (term.textarea) Object.assign(term.textarea, { tabIndex: -1, readOnly: true });
    },
  });
  // Close, Esc and a click outside all end in the dialog's close event.
  const close = () => document.getElementById('dialog').close();
  app.ask(() => [dialogHead(`The agent’s screen: ${label}`, close), h('div', { className: 'term-slot', 'data-keep': 'screen' })], () => hideScreen(app), { wide: true, closeOutside: true });
  void poll(app, viewer, name, run);
}

/** "6 min 41 s", the time of a step. */
export function clock(secs) {
  const whole = Math.max(0, Math.floor(secs));
  const minutes = Math.floor(whole / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return minutes ? `${minutes} min ${String(whole % 60).padStart(2, '0')} s` : `${whole} s`;
}

/** "1 h 15 min" or "6 h", the time used and the time allowed. */
const span = (secs) => {
  const minutes = Math.floor(secs / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
};

/** A timer that counts up in the page (the going step's, a copy being set up) is written into its own text node. */
export function syncClock(app) {
  if (!document.querySelector('.counting[data-at]')) {
    clearInterval(app.clock);
    app.clock = null;
    return;
  }
  if (app.clock) return;
  app.clock = setInterval(() => {
    const times = document.querySelectorAll('.counting[data-at]');
    if (!times.length) return syncClock(app);
    for (const time of times) time.textContent = clock(Number(time.dataset.secs) + (Date.now() - Number(time.dataset.at)) / 1000);
  }, 1000);
}

const showButton = (app, name, run, s, quiet = true) =>
  s.hasScreen &&
  h(
    'button',
    { type: 'button', id: `screen-${s.word}`, className: quiet ? 'btn quiet' : 'btn', 'aria-label': `Show the agent’s screen: ${s.label}`, onclick: () => showScreen(app, name, run, s.word, s.label) },
    'Show screen',
  );

function finished(app, name, run, steps, open) {
  if (!steps.length) return null;
  const sum = steps.reduce((n, s) => n + s.secs, 0);
  return h(
    'details',
    { id: 'finished', className: 'then', open },
    h('summary', {}, h('span', { className: 'mark done', 'aria-hidden': 'true' }), ' ', h('strong', {}, `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} finished`), h('span', { className: 'sm mut' }, ` ${clock(sum)}`)),
    h(
      'ol',
      { className: 'run-steps' },
      steps.map((s) =>
        h(
          'li',
          { className: 'item done' },
          h('div', { className: 'row' }, h('span', { className: 'mark done', 'aria-hidden': 'true' }), h('strong', {}, s.label), h('span', { className: 'sm mut' }, clock(s.secs))),
          showButton(app, name, run, s),
        ),
      ),
    ),
  );
}

function going(app, name, view, s, at) {
  const paused = s.state === 'paused';
  const secs = s.secs + (paused ? 0 : (Date.now() - at) / 1000);
  const phases = s.word === 'build' && view.phaseTotal > 0 ? Array.from({ length: view.phaseTotal }, (_, i) => i) : [];
  return h(
    'section',
    { id: 'now', className: 'card stack tight', 'aria-current': 'step' },
    h(
      'p',
      { className: 'row' },
      paused ? h('span', { className: 'mark paused', 'aria-hidden': 'true' }) : h('span', { className: 'spin', 'aria-hidden': 'true' }),
      h('strong', {}, s.label),
      h('span', { id: 'now-time', className: paused ? 'sm mut' : 'sm mut counting', 'data-secs': s.secs, 'data-at': at }, clock(secs)),
    ),
    s.about && h('p', { className: 'sm' }, s.about),
    s.tries > 1 && h('p', { id: 'tries', className: 'sm' }, h('span', { className: 'tag' }, `Try ${s.tries}`), ' ', TRIES),
    phases.length > 0 &&
      h(
        'ol',
        { id: 'phases', className: 'run-steps' },
        phases.map((i) => {
          const state = i < view.phasesDone ? 'done' : i === view.phasesDone ? 'now' : 'todo';
          const mark = state === 'done' ? h('span', { className: 'mark done', 'aria-hidden': 'true' }) : state === 'now' ? (paused ? h('span', { className: 'mark paused', 'aria-hidden': 'true' }) : h('span', { className: 'spin', 'aria-hidden': 'true' })) : h('span', { className: 'dot', 'aria-hidden': 'true' });
          return h('li', { className: `item ${state}`, 'aria-current': state === 'now' && 'step' }, h('div', { className: 'row' }, mark, h('span', {}, `Phase ${i + 1}`)));
        }),
      ),
    showButton(app, name, view.run, s),
  );
}

function broke(app, name, run, s) {
  return h(
    'li',
    { className: 'item broke' },
    h(
      'div',
      { className: 'stack tight' },
      h('div', { className: 'row' }, h('span', { className: 'mark broke', 'aria-hidden': 'true' }), h('strong', {}, s.label), h('span', { className: 'sm mut' }, clock(s.secs))),
      s.about && h('p', { className: 'sm' }, s.about),
      s.why && h('p', { className: 'why' }, s.why),
    ),
    showButton(app, name, run, s),
  );
}

function later(steps, notReached) {
  return h(
    'ol',
    { className: 'run-steps' },
    steps.map((s) =>
      h(
        'li',
        { className: `item ${notReached ? 'notreached' : 'todo'}` },
        h('div', { className: 'stack tight mut' }, h('div', { className: 'row' }, h('strong', {}, s.label), notReached && h('span', { className: 'sm' }, 'not reached')), s.about && h('p', { className: 'sm' }, s.about)),
      ),
    ),
  );
}

function summary(app, name, view) {
  const { held, ended } = view;
  const stoppable = !ended && (!held || held.kind !== 'stopped');
  const endTone = ended && (ended.quiet ? 'quiet' : ended.kind === 'finished' ? 'good' : 'bad');
  const used = h('p', { className: 'sm mut', id: 'used' }, `${span(view.usedSecs)} used of ${span(view.limitSecs)}`);
  const stopButton = h('button', { type: 'button', id: 'stop-run', className: 'btn', disabled: !!app.draft(name).stopping, onclick: () => stop(app, name) }, 'Stop the run');
  let head;
  if (ended) {
    head = h(
      'div',
      { id: 'ended', className: `banner ${endTone}`, role: 'status' },
      h('p', { className: 'banner-title' }, ended.words),
      ended.button === 'judge' && h('button', { type: 'button', id: 'judge-it', className: 'btn pri', onclick: () => app.go('judge', name, view.run) }, 'Judge it'),
      ended.button === 'why' && h('button', { type: 'button', id: 'see-why', className: 'btn pri', onclick: () => app.go('log', name) }, 'See why'),
    );
  } else if (held) {
    head = h(
      'div',
      { id: 'held', className: 'banner hold', role: 'status' },
      h('p', { className: 'banner-title' }, held.words),
      held.canDo === 'answer' && h('div', { className: 'row answers' }, answers(app, (word) => answer(app, name, word), false)),
      held.canDo === 'carryOn' && h('button', { type: 'button', id: 'carry-on', className: 'btn pri', onclick: () => carryOn(app, name) }, 'Carry on'),
    );
  } else {
    head = h('p', { id: 'summary-line', className: 'strong' }, view.summaryLine);
  }
  const tone = ended ? { quiet: 'calm', good: 'good', bad: 'bad' }[endTone] : held ? 'hold' : 'live';
  return h(
    'section',
    { className: 'stack tight' },
    h('div', { className: 'top' }, head, !held && !ended && used, stoppable && stopButton),
    (held || ended) && used,
    h('div', { id: 'run-bar', className: `progress ${tone}`, role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(view.bar * 100), 'aria-label': view.summaryLine }, h('span', { style: `width:${view.bar * 100}%` })),
  );
}

function body(app, name, view, at) {
  const { run, steps } = view;
  const by = (...states) => steps.filter((s) => states.includes(s.state));
  const now = by('current', 'paused')[0];
  const brokenSteps = by('broke');
  const todo = by('todo');
  const missed = by('notReached');
  return [
    h('p', { className: 'mut' }, `Run ${run}`, view.idea ? `: ${view.idea}` : ''),
    view.goal && h('p', { className: 'sm mut' }, `Goal: ${view.goal}`),
    summary(app, name, view),
    finished(app, name, run, by('done'), view.ended ? true : undefined),
    now && going(app, name, view, now, at),
    brokenSteps.length > 0 && h('ol', { id: 'broke', className: 'run-steps' }, brokenSteps.map((s) => broke(app, name, run, s))),
    todo.length > 0 && h('section', { id: 'to-come', className: 'stack tight mut' }, h('h2', {}, 'Still to come'), later(todo, false)),
    missed.length > 0 && h('section', { id: 'not-reached', className: 'stack tight mut' }, h('h2', {}, 'Not reached'), later(missed, true)),
  ];
}

export function runScreen(app, project) {
  const { name } = project;
  const { data, error, at } = app.shown();
  return h(
    'div',
    { className: 'screen', id: 'run-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Run of ${name}`),
    error && h('p', { className: 'msg bad' }, error),
    data === null && h('p', { className: 'mut' }, 'No run is going.'),
    data === undefined && !error && h('p', { className: 'mut' }, 'Reading the run…'),
    data && body(app, name, data, at ?? Date.now()),
  );
}

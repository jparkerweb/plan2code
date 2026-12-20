// A run in progress: its steps, the time used, Stop and its three answers, and
// the agent's screen, which is only for reading.
import { h } from '../dom.js';

const ANSWERS = [
  ['carry-on-later', 'Carry on later', 'Waits up to 24 hours until you ask it to carry on.'],
  ['wrong-idea', 'Wrong idea', 'The idea is never tried again.'],
  ['not-now', 'Not now', 'Kept with the leftovers.'],
];
const DONE = { done: 'done', current: 'now', todo: 'to come' };
const POLL = 700;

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
  app.nodes.delete('screen');
  app.render();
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
  app.render();
  void poll(app, viewer, name, run);
}

const time = (secs) => {
  const minutes = Math.floor(secs / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

function body(app, name, view) {
  const draft = app.draft(name);
  const { run } = view;
  const { viewer } = app;
  return [
    h('p', { className: 'mut' }, `Run ${run}`, view.idea ? `: ${view.idea}` : ''),
    view.goal && h('p', { className: 'sm mut' }, `Goal: ${view.goal}`),
    view.waitingWords && h('p', { className: 'why', role: 'status' }, view.waitingWords),
    h(
      'section',
      { className: 'card stack' },
      h(
        'ol',
        { className: 'run-steps', 'aria-label': 'Steps of the run' },
        view.steps.map((s) =>
          h(
            'li',
            { className: `item ${s.state}`, 'aria-current': s.state === 'current' && 'step' },
            h('div', {}, h('strong', {}, s.label), h('span', { className: 'sm mut' }, ` ${DONE[s.state]}`), s.note && h('p', { className: 'sm' }, s.note)),
            s.hasScreen &&
              h(
                'button',
                { type: 'button', id: `screen-${s.word}`, className: 'btn', 'aria-label': `Show the agent’s screen: ${s.label}`, onclick: () => showScreen(app, name, run, s.word, s.label) },
                s.state === 'current' ? 'Show the agent’s screen' : 'Show screen',
              ),
          ),
        ),
      ),
      h('p', { className: 'sm', id: 'used' }, `${time(view.usedSecs)} used of ${time(view.limitSecs)}. Tries of this step: ${view.tries}.`),
      view.waiting === 'answer'
        ? h('div', { className: 'row answers' }, answers(app, (word) => answer(app, name, word), false))
        : h(
            'div',
            { className: 'row' },
            view.waiting === 'later' && h('button', { type: 'button', id: 'carry-on', className: 'btn pri', onclick: () => carryOn(app, name) }, 'Carry on'),
            h('button', { type: 'button', id: 'stop-run', className: 'btn', disabled: !!draft.stopping, onclick: () => stop(app, name) }, 'Stop'),
          ),
    ),
    viewer &&
      h(
        'section',
        { className: 'card stack', id: 'viewer', 'aria-label': 'The agent’s screen' },
        h('div', { className: 'top' }, h('h2', {}, `The agent’s screen: ${viewer.label}`), h('button', { type: 'button', id: 'hide-screen', className: 'btn', onclick: () => hideScreen(app) }, 'Hide')),
        h('div', { className: 'term-slot', 'data-keep': 'screen' }),
      ),
  ];
}

export function runScreen(app, project) {
  const { name } = project;
  const { data, error } = app.shown();
  return h(
    'div',
    { className: 'screen', id: 'run-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Run of ${name}`),
    error && h('p', { className: 'msg bad' }, error),
    data === null && h('p', { className: 'mut' }, 'No run is going.'),
    data === undefined && !error && h('p', { className: 'mut' }, 'Reading the run…'),
    data && body(app, name, data),
  );
}

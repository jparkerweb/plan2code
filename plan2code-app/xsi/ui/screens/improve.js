// Step 2, What to improve: goals and ideas side by side, with suggestions the
// person ticks.
import { h } from '../dom.js';
import { clock } from './run.js';

const PARTS = {
  goals: {
    title: 'Goals',
    one: 'goal',
    lead: 'What should get better.',
    explain: ' A goal stays. Every idea has to serve one.',
    empty: 'No goals yet. Write one, or let the agent read the project and suggest some. XSI needs one goal before it can run.',
    placeholder: 'Make the dashboard quicker to open',
  },
  ideas: {
    title: 'Your ideas',
    optional: ' (optional)',
    one: 'idea',
    lead: 'One thing to build.',
    explain: ' An idea is used up: once a run builds it, it leaves this list.',
    empty: 'Nothing here, and that is fine. The agent finds its own ideas from your goals.',
    placeholder: 'Export a theme to a file',
  },
};

const CANCELED = 'Canceled';

/** The time the request has been out, written into its own text node each second. */
function startTimer(state, key) {
  clearInterval(state.timer);
  state.started = Date.now();
  state.timer = setInterval(() => {
    const time = document.getElementById(`wait-time-${key}`);
    if (time) time.textContent = clock((Date.now() - state.started) / 1000);
  }, 1000);
}

async function ask(app, name, key) {
  const state = (app.draft(name)[key] ??= {});
  if (state.busy) return;
  // What is ticked stays when more are asked for; what was on screen comes back on Cancel.
  const before = state.list;
  const kept = (before ?? []).filter((s) => s.ticked);
  Object.assign(state, { busy: true, error: null, words: null, note: null, list: null });
  startTimer(state, key);
  app.render();
  try {
    const { suggestions: found, asked } = await app.api.suggest(name, key, state.shown ?? [], (state.hint ?? '').trim());
    state.shown = [...(state.shown ?? []), ...found.map((s) => ({ text: s.text, kind: s.kind ?? '' }))];
    if (!found.length && !before) {
      state.error = true;
    } else if (!found.length) {
      state.list = before;
      state.note = 'Nothing new came back.';
    } else {
      state.list = [...kept, ...found.filter((s) => !kept.some((k) => k.text === s.text)).map((s) => ({ ...s, ticked: false }))];
      state.came = found.length;
      state.asked = asked;
    }
  } catch (words) {
    if (String(words) === CANCELED) state.list = before;
    else if (before) {
      state.list = before;
      app.error(words);
    } else Object.assign(state, { error: true, words: String(words ?? '').trim() });
  }
  clearInterval(state.timer);
  state.timer = null;
  state.busy = false;
  app.render();
}

/** The optional words that steer the next ask. Kept while the window is open, never saved. */
function hintBox(app, project, key) {
  const { name, settings } = project;
  const state = (app.draft(name)[key] ??= {});
  return h('input', {
    type: 'text',
    id: `hint-${key}`,
    className: 'hint',
    'aria-label': `Hint for ${key} (optional)`,
    placeholder: 'Optional hint, such as accessibility',
    maxlength: 200,
    disabled: !settings.agent,
    value: state.hint ?? '',
    oninput: (e) => (state.hint = e.target.value),
    onkeydown: (e) => {
      // Escape closes the tray around the box, which would lose the suggestions.
      if (e.key === 'Escape') e.stopPropagation();
      else if (e.key === 'Enter') ask(app, name, key);
    },
  });
}

function suggestions(app, project, key) {
  const { name, settings } = project;
  const state = (app.draft(name)[key] ??= {});
  // Closing saves nothing, and forgets what was shown.
  const close = () => {
    Object.assign(state, { list: null, error: null, words: null, note: null, shown: [], came: 0 });
    app.render();
  };
  const escape = (e) => e.key === 'Escape' && close();
  if (state.busy) {
    const cancel = () => void Promise.resolve(app.api.cancelSuggest(name)).catch(() => {});
    return h(
      'div',
      { className: 'tray', role: 'status' },
      h(
        'div',
        { className: 'row' },
        h('span', { className: 'spin', 'aria-hidden': 'true' }),
        h('span', { className: 'sm' }, `Reading the project for ${key}…`),
        h('span', { id: `wait-time-${key}`, className: 'sm mut' }, clock((Date.now() - state.started) / 1000)),
        h('button', { type: 'button', id: `cancel-${key}`, className: 'btn quiet', onclick: cancel }, 'Cancel'),
      ),
    );
  }
  if (state.error) {
    return h(
      'div',
      { className: 'tray', role: 'alert', onkeydown: escape },
      h('p', { className: 'msg bad' }, 'No suggestions came back. What you wrote is saved.'),
      state.words && h('p', { className: 'sm mut' }, state.words),
      h(
        'div',
        { className: 'row' },
        h('button', { type: 'button', id: `suggest-${key}`, className: 'btn', onclick: () => ask(app, name, key) }, 'Try again'),
        hintBox(app, project, key),
        h('button', { type: 'button', id: `close-${key}`, className: 'btn quiet', onclick: close }, 'Close'),
      ),
    );
  }
  if (!state.list) {
    return h(
      'div',
      { className: 'row' },
      h('button', { type: 'button', id: `suggest-${key}`, className: 'btn', disabled: !settings.agent, onclick: () => ask(app, name, key) }, `Suggest ${key}`),
      hintBox(app, project, key),
      !settings.agent && h('span', { className: 'sm mut' }, 'Pick an agent in step 1 to get suggestions.'),
    );
  }
  const addTicked = async () => {
    const add = (state.list ?? []).filter((s) => s.ticked).map((s) => s.text);
    // Closed first: a second press while the save goes would add them again.
    close();
    if (add.length) await app.save({ [key]: [...settings[key], ...add] }, name);
  };
  const short = state.came > 0 && state.came < state.asked;
  return h(
    'div',
    { className: 'tray', id: `tray-${key}`, onkeydown: escape },
    h('p', { className: 'sm mut' }, 'Tick the ones you want. They are added to what you already have.'),
    state.list.map((s, i) =>
      h(
        'label',
        {},
        h('input', { type: 'checkbox', id: `tick-${key}-${i}`, checked: s.ticked, onchange: (e) => (s.ticked = e.target.checked) }),
        h('span', {}, s.kind && h('span', { className: 'tag' }, s.kind), s.kind && ' ', s.text, h('br'), h('span', { className: 'sm mut' }, s.why)),
      ),
    ),
    short && h('p', { id: `count-${key}`, className: 'sm mut' }, `${state.came} ${state.came === 1 ? 'suggestion' : 'suggestions'} came back, not ${state.asked}.`),
    state.note && h('p', { id: `note-${key}`, className: 'sm mut', role: 'status' }, state.note),
    h(
      'div',
      { className: 'row' },
      h('button', { type: 'button', id: `add-ticked-${key}`, className: 'btn pri', onclick: addTicked }, `Add ticked ${key}`),
      h('button', { type: 'button', id: `close-${key}`, className: 'btn quiet', onclick: close }, 'Close'),
    ),
    h(
      'div',
      { className: 'row' },
      h('button', { type: 'button', id: `more-${key}`, className: 'btn', onclick: () => ask(app, name, key) }, 'Suggest more'),
      hintBox(app, project, key),
    ),
  );
}

function list(app, project, key) {
  const part = PARTS[key];
  const items = project.settings[key];
  const draft = app.draft(project.name);
  const Name = part.one[0].toUpperCase() + part.one.slice(1);
  const save = (next) => app.save({ [key]: next }, project.name);
  const move = (from, to) => {
    const next = [...items];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  const add = () => {
    const input = document.getElementById(`new-${part.one}`);
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    draft[`new-${key}`] = '';
    save([...items, text]);
    app.render();
  };
  return h(
    'section',
    { className: 'stack', 'aria-labelledby': `head-${key}` },
    h('h2', { id: `head-${key}` }, part.title, part.optional && h('span', { className: 'mut light' }, part.optional)),
    h('p', {}, h('strong', {}, part.lead), part.explain),
    items.length === 0 && h('p', { className: 'why' }, part.empty),
    h(
      'ul',
      { id: `list-${key}` },
      items.map((text, i) =>
        h(
          'li',
          { className: 'item' },
          h(
            'div',
            {},
            h('input', { type: 'text', id: `${part.one}-${i}`, 'aria-label': `${Name} ${i + 1}`, value: text, onchange: (e) => save(items.map((old, at) => (at === i ? e.target.value : old))) }),
            key === 'ideas' && project.passedOver.includes(text) && h('p', { className: 'sm mut' }, 'Serves no goal yet, so it may be passed over'),
          ),
          h('button', { type: 'button', id: `up-${part.one}-${i}`, className: 'icon', 'aria-label': `Move ${part.one} ${i + 1} up`, disabled: i === 0, onclick: () => move(i, i - 1) }, '↑'),
          h('button', { type: 'button', id: `down-${part.one}-${i}`, className: 'icon', 'aria-label': `Move ${part.one} ${i + 1} down`, disabled: i === items.length - 1, onclick: () => move(i, i + 1) }, '↓'),
          h('button', { type: 'button', id: `remove-${part.one}-${i}`, className: 'icon', 'aria-label': `Remove ${part.one} ${i + 1}`, onclick: () => save(items.filter((_, at) => at !== i)) }, '×'),
        ),
      ),
    ),
    h(
      'div',
      { className: 'add' },
      h('input', {
        type: 'text',
        id: `new-${part.one}`,
        'aria-label': `New ${part.one}`,
        placeholder: part.placeholder,
        value: draft[`new-${key}`] ?? '',
        oninput: (e) => (draft[`new-${key}`] = e.target.value),
        onkeydown: (e) => e.key === 'Enter' && add(),
      }),
      h('button', { type: 'button', id: `add-${part.one}`, className: 'btn', onclick: add }, `Add ${part.one}`),
    ),
    suggestions(app, project, key),
  );
}

export function improveStep(app, project) {
  return [
    project.goalsHint && h('p', { className: 'why', role: 'status' }, project.goalsHint),
    h('div', { className: 'pair' }, list(app, project, 'goals'), list(app, project, 'ideas')),
    h('p', { className: 'why' }, 'Each run compares your ideas with the agent’s own, three to five in all, and builds one. Yours go first when two are close. If none is good enough, the run stops.'),
  ];
}

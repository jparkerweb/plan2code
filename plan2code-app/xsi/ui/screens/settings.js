// The app's own settings, the one question about starting at sign-in, and one
// project's own settings page. A <dialog> closes on Escape by itself.
import { h } from '../dom.js';

const NOTE = 'Your system may warn about an app that is not signed.';

function show(app, title, ...body) {
  const dialog = document.getElementById('dialog');
  // A question asked before is gone, and is not drawn over this one.
  app.panel = null;
  dialog.replaceChildren(h('h2', { id: 'dialog-title' }, title), ...body);
  dialog.oncancel = null;
  if (!dialog.open) dialog.showModal();
  return dialog;
}

async function set(app, on) {
  await app.call(async () => {
    await app.api.signIn(on);
    app.data.startAtSignIn = on;
    app.data.askedAboutSignIn = true;
  });
}

function box(checked, onchange) {
  return h('label', {}, h('input', { type: 'checkbox', id: 'sign-in', checked, onchange }), h('span', {}, 'Start XSI when I sign in'));
}

export function signInDialog(app) {
  const dialog = show(
    app,
    'Start with your computer?',
    h('p', {}, `Schedules only run while XSI is running. ${NOTE}`),
    box(true),
    h(
      'div',
      { className: 'row' },
      h(
        'button',
        {
          type: 'button',
          id: 'sign-in-done',
          className: 'btn pri',
          onclick: async () => {
            await set(app, document.getElementById('sign-in').checked);
            dialog.close();
          },
        },
        'Done',
      ),
    ),
  );
  // Escape is an answer too: it is asked once, and nothing is turned on.
  dialog.oncancel = () => void set(app, false);
}

/** Runs at once, the usage rule, the copies folder and starting at sign-in. */
export function settingsDialog(app) {
  const state = {};
  const read = async () => {
    // A program that cannot say still has the sign-in setting.
    try {
      state.saved = await app.api.appSettings();
    } catch {
      state.saved = null;
    }
    app.paint();
  };
  const save = async (patch) => {
    Object.assign(state.saved, patch);
    app.paint();
    await app.call(() => app.api.saveAppSettings(patch));
    await read();
  };
  const move = async () => {
    const folder = await app.call(() => app.api.pickFolder());
    if (!folder) return;
    state.moving = true;
    state.notes = null;
    app.paint();
    const notes = await app.call(() => app.api.moveCopies(folder));
    state.moving = false;
    if (notes) state.notes = notes.length ? notes : ['The copies were moved.'];
    await read();
  };
  const percent = (value) => save({ usagePercent: Math.min(100, Math.max(1, Math.round(Number(value)) || 1)) });
  const settings = () => {
    const { saved } = state;
    if (!saved) return null;
    return [
      h(
        'label',
        { className: 'f' },
        'Runs at once',
        h('select', { id: 'runs-at-once', value: String(saved.runsAtOnce), onchange: (e) => save({ runsAtOnce: Number(e.target.value) }) }, [1, 2, 3].map((n) => h('option', { value: n }, n))),
      ),
      h('label', {}, h('input', { type: 'checkbox', id: 'usage-rule', checked: saved.usageRule, onchange: (e) => save({ usageRule: e.target.checked }) }), h('span', {}, 'Hold runs back when the agent’s usage is high')),
      saved.usageRule && h('label', { className: 'f' }, 'Usage limit, in percent', h('input', { type: 'number', id: 'usage-percent', min: 1, max: 100, value: saved.usagePercent, onchange: (e) => percent(e.target.value) })),
      h(
        'div',
        { className: 'stack tight' },
        h('h3', {}, 'Where XSI keeps its copies'),
        h('p', { className: 'path', id: 'copies-folder' }, saved.copiesFolder),
        h('div', {}, h('button', { type: 'button', id: 'move-copies', className: 'btn', disabled: saved.runGoing || !!state.moving, onclick: move }, 'Move')),
        saved.runGoing && h('p', { className: 'sm mut' }, 'The copies can be moved while no run is going.'),
        h('div', { role: 'status' }, state.moving && h('p', { className: 'msg mut' }, 'Moving the copies…'), state.notes?.map((words) => h('p', { className: 'msg' }, words))),
      ),
    ];
  };
  app.ask(() => [
    h('h2', { id: 'dialog-title' }, 'Settings'),
    settings(),
    box(app.data.startAtSignIn, (e) => set(app, e.target.checked)),
    h('p', { className: 'sm mut' }, NOTE),
    h('div', { className: 'row' }, h('button', { type: 'button', id: 'settings-close', className: 'btn', onclick: () => app.close() }, 'Close')),
  ]);
  void read();
}

const megabytes = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

async function remove(app, name) {
  const done = await app.call(() => app.api.removeProject(name));
  if (!done) return;
  app.drafts.delete(name);
  await app.reload();
  app.confirm(
    `Also delete its saved specs and log (${megabytes(done.keptBytes)})?`,
    [`${name} was removed. No branch was touched.`, ...(done.keptRuns?.length ? [`The commits of its waiting runs are kept under ${done.keptRuns.join(', ')}.`] : []), ...(done.lostRuns?.length ? [`The commits of ${done.lostRuns.length === 1 ? 'run' : 'runs'} ${done.lostRuns.join(', ')} are no longer in the project, so they could not be kept.`] : []), ...(done.saved ? [`Its unfinished work is kept under ${done.saved}.`] : [])],
    'Yes, delete them',
    () => void app.call(() => app.api.deleteProjectData(name)),
    'No, keep them',
  );
}

export function projectSettings(app, project) {
  const { name, settings } = project;
  const draft = app.draft(name);
  const rebuild = async () => {
    draft.rebuilding = true;
    draft.rebuilt = null;
    app.render();
    draft.rebuilt = await app.call(() => app.api.rebuildCopy(name));
    draft.rebuilding = false;
    app.render();
  };
  const flip = (key, id, label) => h('label', {}, h('input', { type: 'checkbox', id, checked: settings[key], onchange: (e) => app.save({ [key]: e.target.checked }, name) }), h('span', {}, label));
  const ask = () => app.confirm(`Remove ${name} from XSI?`, ['XSI’s copy is removed. No branch is removed.', ...(project.waiting?.length ? [`Runs waiting for you leave XSI for good, also when you add the project again: ${project.waiting.join('; ')}. Their commits are kept in the project.`] : [])], 'Remove this project', () => void remove(app, name));
  return h(
    'div',
    { className: 'screen', id: 'settings-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Project settings for ${name}`),
    h(
      'section',
      { className: 'card stack' },
      flip('notifications', 'notifications', 'Notify me when something needs me'),
      flip('commitLine', 'commit-line', 'Add the "Built by XSI" line to commits'),
      h('h2', {}, 'XSI’s copy'),
      h('div', {}, h('button', { type: 'button', id: 'rebuild-copy', className: 'btn', disabled: !!draft.rebuilding, onclick: rebuild }, 'Rebuild the copy')),
      h('div', { role: 'status' }, draft.rebuilding && h('p', { className: 'msg mut' }, 'Rebuilding the copy…'), draft.rebuilt && h('p', { className: 'msg' }, draft.rebuilt)),
      h('h2', {}, 'Remove'),
      h('p', { className: 'sm mut' }, 'Unfinished work is saved first. A run that is going has to be stopped first.'),
      h('div', {}, h('button', { type: 'button', id: 'remove-project', className: 'btn', onclick: ask }, 'Remove this project')),
    ),
  );
}

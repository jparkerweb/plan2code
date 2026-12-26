// The window: projects on the side, one screen in the main area, one dialog
// for questions. What a screen shows comes from the program; the page keeps
// only drafts and what is busy.
import { api } from './api.js';
import { h, morph, dialogHead } from './dom.js';
import { addScreen } from './screens/add.js';
import { stepsScreen } from './screens/steps.js';
import { settingsDialog, signInDialog, projectSettings } from './screens/settings.js';
import { overviewScreen } from './screens/overview.js';
import { runScreen, syncClock } from './screens/run.js';
import { judgeScreen } from './screens/judge.js';
import { keptScreen } from './screens/kept.js';
import { logScreen } from './screens/log.js';

const MERGING = 'Merging the whole XSI branch by hand brings no changelog entries, and nobody should build their own work on it.';
// What a page reads from the program, again on every change.
const FETCH = {
  run: () => api.runView(app.current),
  judge: async () => {
    // Without its changes the page still opens: the run can be rejected there.
    const changes = api.changes(app.current, app.run).then((files) => ({ files }), (words) => ({ files: [], filesError: String(words) }));
    const [page, shown] = await Promise.all([api.judge(app.current, app.run), changes]);
    return { ...page, ...shown };
  },
  kept: () => api.kept(app.current),
  log: () => api.logView(app.current),
};
const SCREENS = { run: runScreen, judge: judgeScreen, kept: keptScreen, log: logScreen, settings: projectSettings };
const viewKey = () => `${app.page}|${app.current}|${app.run}`;
let fetched = 0;
let reloaded = 0;

const app = {
  api,
  data: { projects: [], problems: [], startAtSignIn: false, askedAboutSignIn: false, update: null },
  agents: [],
  /** The project shown, if the page is one project's. */
  current: null,
  /** add, overview, steps, run, judge, kept, log or settings. */
  page: 'add',
  /** The run being judged. */
  run: null,
  step: 1,
  /** What needs the person, or null when the program could not say. */
  overview: null,
  /** What the page read: { key, data, error }. */
  view: {},
  /** The question shown in the dialog: { draw, dismiss }. */
  panel: null,
  /** The agent's screen being shown. */
  viewer: null,
  /** The interval counting the going step's timer, and the one re-reading a run that goes. */
  clock: null,
  rereading: null,
  /** Elements drawn once, put into their data-keep slots after each draw. */
  nodes: new Map(),
  /** What is busy, failed or typed, per project; never saved. */
  drafts: new Map(),

  project: () => app.data.projects.find((p) => p.name === app.current),
  draft(name = app.current) {
    if (!app.drafts.has(name)) app.drafts.set(name, {});
    return app.drafts.get(name);
  },
  render,
  error(words) {
    alerts.replaceChildren(h('p', {}, String(words), h('button', { type: 'button', onclick: () => alerts.replaceChildren() }, 'Close')));
    placeAlerts();
  },
  /** Run one call; its failure is shown and read out. */
  async call(work) {
    try {
      return await work();
    } catch (words) {
      app.error(words);
      return undefined;
    }
  },
  /** Put a project the program answered with in place of the one held. */
  keep(project) {
    const at = app.data.projects.findIndex((p) => p.name === project.name);
    if (at < 0) app.data.projects.push(project);
    else app.data.projects[at] = project;
    render();
  },
  /** Save a change at once. Saves go one after another, in the order made. */
  save(patch, name = app.current) {
    const project = app.data.projects.find((p) => p.name === name);
    // Held and drawn before the answer: the next change starts from this one,
    // also in the handlers on the screen, which hold what was drawn.
    if (project) project.settings = { ...project.settings, ...patch };
    pending += 1;
    if (project) render();
    saves = saves.then(async () => {
      const saved = await app.call(() => api.update(name, patch));
      pending -= 1;
      // An answer with more saves behind it is older than what is shown.
      if (pending) return;
      if (!saved) return app.reload();
      const wasOn = app.data.projects.find((p) => p.name === name)?.settings.on;
      app.keep(saved);
      if (wasOn && !saved.settings.on) app.error(`XSI was turned off for ${name}. ${saved.missing.map((m) => m.words).join(' ')}`);
      if (saved.settings.schedule && !app.data.askedAboutSignIn) {
        app.data.askedAboutSignIn = true;
        signInDialog(app);
      }
    });
    return saves;
  },
  async reload() {
    await app.call(async () => {
      const mine = ++reloaded;
      const [data, overview] = await Promise.all([
        api.state(),
        api.overview().catch((words) => {
          if (typeof words === 'string') app.error(words);
          return null;
        }),
      ]);
      // A change still on its way would be undone by an older picture.
      if (pending || mine !== reloaded) return;
      app.data = data;
      app.overview = overview;
      for (const draft of app.drafts.values()) draft.usualAsked = false;
      if (app.current && !app.project()) Object.assign(app, { current: null, page: overview && data.projects.length ? 'overview' : 'add' });
      render();
      await app.refresh();
    });
  },
  /** Read what the page shows. An answer for a page since left is dropped. */
  async refresh() {
    const fetch = FETCH[app.page];
    if (!fetch) return;
    const key = viewKey();
    const mine = ++fetched;
    let view;
    try {
      view = { key, data: await fetch(), at: Date.now() };
    } catch (words) {
      view = { key, error: String(words) };
    }
    if (mine !== fetched || key !== viewKey()) return;
    app.view = view;
    render();
  },
  /** What the page read, once it has. */
  shown: () => (app.view.key === viewKey() ? app.view : {}),
  go(page, name = null, run = null) {
    Object.assign(app, { page, current: name, run, step: 1, view: {} });
    app.viewer?.term.dispose();
    app.viewer = null;
    app.nodes.clear();
    render();
    // Where the pressed button went away, the keyboard starts at the title.
    if (document.activeElement === document.body) document.getElementById('page-title')?.focus();
    document.getElementById('main').scrollTop = 0;
    void app.refresh();
  },
  open(name) {
    app.go(name ? 'steps' : 'add', name);
  },
  /** Ask in the dialog. `draw` is drawn again with the page; `dismiss` runs when it is closed without an answer. */
  ask(draw, dismiss, options = {}) {
    const dialog = document.getElementById('dialog');
    app.panel = { draw, dismiss };
    dialog.oncancel = null;
    dialog.classList.toggle('wide', !!options.wide);
    dialog.classList.toggle('full', !!options.full);
    // A click on the dialog element itself, outside its box, landed on the backdrop.
    const outside = ({ target, clientX: x, clientY: y }) => {
      const box = dialog.getBoundingClientRect();
      return target === dialog && (x < box.left || x > box.right || y < box.top || y > box.bottom);
    };
    dialog.onclick = options.closeOutside ? (event) => outside(event) && dialog.close() : null;
    document.body.append(alerts);
    dialog.replaceChildren();
    paint();
    if (!dialog.open) dialog.showModal();
    placeAlerts();
  },
  paint: () => paint(),
  close() {
    app.panel = null;
    const dialog = document.getElementById('dialog');
    dialog.classList.remove('wide', 'full');
    dialog.onclick = null;
    dialog.close();
    placeAlerts();
  },
  /** A yes or no question. The keyboard starts on No. */
  confirm(title, lines, yes, act, no = 'Cancel') {
    const answer = () => {
      app.close();
      act();
    };
    app.ask(() => [
      dialogHead(title),
      lines.map((words) => h('p', {}, words)),
      h(
        'div',
        { className: 'row' },
        h('button', { type: 'button', id: 'confirm-no', className: 'btn', autofocus: true, onclick: () => app.close() }, no),
        h('button', { type: 'button', id: 'confirm-yes', className: 'btn pri', onclick: answer }, yes),
      ),
    ]);
  },
  async added(name) {
    await app.reload();
    app.open(name);
  },
};
const alerts = document.getElementById('alerts');
/** Beside an open question nothing outside it can be pressed or read. */
function placeAlerts() {
  const dialog = document.getElementById('dialog');
  (dialog.open ? dialog : document.body).append(alerts);
}
function paint() {
  if (!app.panel) return;
  const dialog = document.getElementById('dialog');
  const body = h('div', { id: 'panel', className: 'stack' }, app.panel.draw());
  if (dialog.firstElementChild?.id === 'panel') morph(dialog.firstElementChild, body);
  else dialog.replaceChildren(body);
  fillSlots(dialog);
}

/** Put what was drawn once (the terminal) into the empty slots of `root`. */
function fillSlots(root) {
  for (const slot of root.querySelectorAll('[data-keep]')) {
    const kept = !slot.firstChild && app.nodes.get(slot.dataset.keep);
    if (!kept) continue;
    slot.append(kept.node);
    kept.attached?.();
  }
}

/** A run that goes is read again every 5 seconds, a safety net beside xsi-changed. One timer at most. */
function syncRereading() {
  const view = app.shown().data;
  const going = app.page === 'run' ? !!view && !view.ended : app.page === 'overview' && !!app.overview?.projects.some((p) => p.state === 'Running');
  if (!going) {
    clearInterval(app.rereading);
    app.rereading = null;
  } else if (!app.rereading) {
    app.rereading = setInterval(() => void app.reload(), 5000);
  }
}
let saves = Promise.resolve();
let pending = 0;

function side() {
  return h(
    'nav',
    { id: 'side', 'aria-label': 'Projects' },
    h('div', { className: 'brand' }, h('strong', {}, 'XSI'), h('span', { className: 'badge' }, 'Experimental')),
    app.overview &&
      app.data.projects.length > 0 &&
      h('button', { type: 'button', id: 'nav-overview', className: 'btn', 'aria-current': app.page === 'overview' && 'page', onclick: () => app.go('overview') }, 'Overview'),
    h(
      'ul',
      {},
      app.data.projects.map((p) =>
        h(
          'li',
          {},
          h(
            'button',
            { type: 'button', id: `project-${p.name}`, className: 'project', 'aria-current': p.name === app.current && 'page', onclick: () => app.open(p.name) },
            h('span', {}, p.name),
            h('span', { className: 'sm mut' }, p.running ? 'Run going' : p.settings.on ? 'On' : 'Off'),
          ),
        ),
      ),
    ),
    h('button', { type: 'button', id: 'add-project', className: 'btn', 'aria-current': app.page === 'add' && 'page', onclick: () => app.open(null) }, 'Add a project'),
    h('button', { type: 'button', id: 'app-settings', className: 'btn quiet', onclick: () => settingsDialog(app) }, 'Settings'),
  );
}

/** The way to each page of one project. */
function projectNav(project) {
  const { name } = project;
  const needs = (app.overview?.needs ?? []).filter((n) => n.project === name && (n.kind === 'judge' || n.kind === 'outside'));
  const row = app.overview?.projects.find((p) => p.name === name);
  const approved = row?.approved ?? [];
  const waiting = [...new Set([...needs.map((n) => n.run), ...approved, app.page === 'judge' ? app.run : null])].filter((run) => run != null);
  const going = project.running || row?.run != null || app.page === 'run';
  const to = (id, label, page, run = null) =>
    h('button', { type: 'button', id, className: 'btn quiet', 'aria-current': app.page === page && app.run === run && 'page', onclick: () => app.go(page, name, run) }, label);
  return h(
    'nav',
    { id: 'project-nav', className: 'row', 'aria-label': `Pages of ${name}` },
    to('nav-steps', 'Setup', 'steps'),
    going && to('nav-run', 'Run going', 'run'),
    waiting.map((run) => to(`nav-judge-${run}`, approved.includes(run) ? `Approved run ${run}` : `Judge run ${run}`, 'judge', run)),
    to('nav-kept', 'Kept runs', 'kept'),
    to('nav-log', 'Log', 'log'),
    to('nav-settings', 'Project settings', 'settings'),
  );
}

function screen(project) {
  if (app.page === 'overview' && app.overview) return overviewScreen(app);
  if (!project) return addScreen(app);
  return (SCREENS[app.page] ?? stepsScreen)(app, project);
}

/** Update was pressed: with a run going the program asks first, after the run or now. */
async function pressUpdate(how = null) {
  const answer = await app.call(() => api.startUpdate(how));
  if (answer?.ask) askUpdate(answer.run ?? true);
}

/** Asked only while a run goes, or something pressed here (`run` false). Closing the question updates nothing. */
function askUpdate(run) {
  const answer = (how) => {
    app.close();
    void pressUpdate(how);
  };
  app.ask(() => [
    h('h2', { id: 'dialog-title' }, run ? 'A run is going.' : 'XSI is still working on something you asked for.'),
    h('button', { type: 'button', id: 'update-after', className: 'btn', onclick: () => answer('after') }, run ? 'Update after the run' : 'Update when it is done'),
    h('p', { className: 'sm mut' }, `No new turns start; the update goes ahead by itself once ${run ? 'the run' : 'it'} is done.`),
    h('button', { type: 'button', id: 'update-now', className: 'btn', onclick: () => answer('now') }, 'Update now'),
    h('p', { className: 'sm mut' }, run ? 'The run is cut off and carries on later from its last finished step, with the new version.' : 'What it is doing is cut off and left unfinished.'),
    h('button', { type: 'button', id: 'update-cancel', className: 'btn pri', autofocus: true, onclick: () => app.close() }, 'Cancel'),
  ]);
}

/** The line on top of every page when XSI and the skills differ or a newer release is out. */
function updateLine() {
  const update = app.data.update;
  if (!update?.line) return null;
  return h(
    'div',
    { id: 'update-line', className: 'msg row', role: 'status' },
    h('p', { className: update.kind === 'mismatch' ? 'msg bad' : 'msg' }, update.line),
    update.updating
      ? h('p', { className: 'msg mut' }, 'Updating. XSI quits and starts again by itself.')
      : h('button', { type: 'button', id: 'update-press', className: 'btn pri', onclick: () => void pressUpdate() }, 'Update'),
    update.problem && h('p', { className: 'msg bad' }, update.problem),
  );
}

function render() {
  const project = app.project();
  const main = h(
    'main',
    { id: 'main' },
    updateLine(),
    app.data.problems.map((words) => h('p', { className: 'msg bad' }, words)),
    project && projectNav(project),
    project && (app.page === 'steps' || app.page === 'settings') && h('p', { className: 'merging sm mut' }, MERGING),
    screen(project),
  );
  const held = document.activeElement;
  const { id, selectionStart, selectionEnd } = held ?? {};
  morph(document.getElementById('side'), side());
  morph(document.getElementById('main'), main);
  paint();
  fillSlots(document.getElementById('main'));
  // A part that moved was made again: the focus goes to its new element.
  const again = id && document.activeElement !== held && document.getElementById(id);
  if (again) {
    again.focus();
    if (typeof selectionStart === 'number') again.setSelectionRange(selectionStart, selectionEnd);
  }
  syncClock(app);
  syncRereading();
}

async function lookAtTheme() {
  try {
    window.xsiTheme.paint(await api.theme());
  } catch {
    // No console, no node or no theme: the last one, or tokens.css, stands.
  }
}

/** Quitting while a run goes, or something pressed here (`run` false), is asked here. Closing the question cancels. */
function askQuit({ run = true } = {}) {
  const answer = (how) => {
    app.close();
    void app.call(() => api.quit(how));
  };
  app.ask(
    () => [
      h('h2', { id: 'dialog-title' }, run ? 'A run is going.' : 'XSI is still working on something you asked for.'),
      h('button', { type: 'button', id: 'quit-when-done', className: 'btn', onclick: () => answer('when-done') }, run ? 'Quit when the run is done' : 'Quit when it is done'),
      h('p', { className: 'sm mut' }, 'No new turns start.'),
      h('button', { type: 'button', id: 'quit-now', className: 'btn', onclick: () => answer('now') }, run ? 'Quit now and carry on later' : 'Quit now and leave it unfinished'),
      h('button', { type: 'button', id: 'quit-cancel', className: 'btn pri', autofocus: true, onclick: () => answer('cancel') }, 'Cancel'),
    ],
    () => void app.call(() => api.quit('cancel')),
  );
}

document.getElementById('dialog').addEventListener('close', (event) => {
  // Another question may already have taken its place; an answer leaves no panel.
  if (event.target.open) return;
  event.target.classList.remove('wide', 'full');
  placeAlerts();
  const { panel } = app;
  app.panel = null;
  panel?.dismiss?.();
});
window.addEventListener('focus', lookAtTheme);
api.on('xsi-ask-quit', (asked) => askQuit(asked ?? {}));
// Registered last: the one every change comes through.
api.onChanged(() => app.reload());
lookAtTheme();
await app.reload();
if (app.data.projects.length) {
  if (app.overview) app.go('overview');
  else app.open(app.data.projects[0].name);
}
api.agents().then((agents) => {
  app.agents = agents;
  render();
}, app.error);
export { app };

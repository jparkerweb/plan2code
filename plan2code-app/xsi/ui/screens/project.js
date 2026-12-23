// Step 1, Project: the folder and its checks, the branch, the agent, what gets
// the copy ready, and the version.
import { h } from '../dom.js';

const STRENGTHS = [
  ['idea', 'Choosing the idea'],
  ['pathfinder', 'Pathfinder'],
  ['plan', 'Plan'],
  ['document', 'Document'],
  ['build', 'Build'],
  ['review', 'Review'],
  ['finalize', 'Finalize'],
  ['challenger', 'Challenger'],
  ['repair', 'Repairs'],
];

/** Run `work` with `draft[key]` marked busy, then draw again. */
async function busy(app, draft, key, work) {
  if (draft[key]) return;
  draft[key] = true;
  app.render();
  try {
    await work();
  } finally {
    draft[key] = false;
    app.render();
  }
}

/** The facts read from the folder, asked once each time the window is open. */
function load(app, name, draft) {
  if (draft.loaded) return;
  draft.loaded = true;
  const { api } = app;
  queueMicrotask(() =>
    app.call(async () => {
      try {
        const [checks, branches, versions] = await Promise.all([api.checkProject(name), api.branches(name), api.versionSuggestions(name)]);
        Object.assign(draft, { checks, branches, versions });
        app.render();
      } catch (words) {
        // Asked again the next time the step is drawn.
        draft.loaded = false;
        throw words;
      }
    }),
  );
}

function runTest(app, name, again) {
  const draft = app.draft(name);
  return busy(app, draft, 'testing', async () => {
    draft.testError = null;
    try {
      app.keep(await app.api.testAgent(name, again));
    } catch (words) {
      draft.testError = String(words);
    }
  });
}

function checks(draft) {
  return h(
    'div',
    { id: 'checks', role: 'status' },
    !draft.checks && h('p', { className: 'msg mut' }, 'Checking git, Node, the folder, submodules and the XSI branch…'),
    draft.checks?.length === 0 && h('p', { className: 'msg good' }, 'The folder passed every check.'),
    draft.checks?.map((words) => h('p', { className: 'msg bad' }, words)),
  );
}

function testResult(agent, draft, test) {
  if (draft.testing) return h('p', { className: 'msg mut' }, `Testing ${agent.label} in XSI’s copy. This takes up to three minutes…`);
  if (draft.testError) return h('p', { className: 'msg bad' }, draft.testError);
  if (!test) return h('p', { className: 'msg mut' }, 'Not tested yet.');
  const words = test.passed ? 'passed the short test.' : 'failed the short test.';
  return h('p', { className: `msg ${test.passed ? 'good' : 'bad'}` }, `${agent.label} ${words}`, test.reason ? ` ${test.reason}` : '');
}

function agentPart(app, project, draft) {
  const { settings, name, test } = project;
  const usable = app.agents.filter((a) => !a.whyNot);
  const unusable = app.agents.filter((a) => a.whyNot);
  const agent = app.agents.find((a) => a.id === settings.agent);
  const pick = async (id) => {
    draft.testError = null;
    await app.save({ agent: id }, name);
    if (id) await runTest(app, name, false);
  };
  return h(
    'div',
    { className: 'stack' },
    h(
      'label',
      { className: 'f' },
      'Agent',
      h(
        'select',
        { id: 'agent', value: settings.agent, onchange: (e) => pick(e.target.value) },
        h('option', { value: '' }, 'Pick an agent'),
        usable.map((a) => h('option', { value: a.id }, a.label)),
      ),
    ),
    unusable.length > 0 &&
      h(
        'ul',
        { className: 'sm mut', id: 'unusable', 'aria-label': 'Agents that cannot be used' },
        unusable.map((a) => h('li', {}, `${a.label}: ${a.whyNot}`)),
      ),
    agent &&
      h(
        'div',
        { className: 'stack' },
        h('p', { className: 'sm mut', id: 'tried' }, agent.tried),
        h('div', { id: 'test-result', role: 'status' }, testResult(agent, draft, test)),
        h('div', {}, h('button', { type: 'button', id: 'test-again', className: 'btn', disabled: !!draft.testing, onclick: () => runTest(app, name, true) }, test ? 'Test again' : 'Test')),
        project.keepsServices &&
          h(
            'div',
            { className: 'warning', id: 'services' },
            h('p', {}, `${agent.label} cannot be started without your connected services. During a run it can read and use whatever they reach, such as mail or documents, with nobody watching.`),
            h(
              'label',
              {},
              h('input', {
                type: 'checkbox',
                id: 'services-box',
                checked: settings.ticked.servicesAgent === settings.agent,
                onchange: (e) => app.save({ ticked: { ...settings.ticked, servicesAgent: e.target.checked ? settings.agent : null } }),
              }),
              h('span', {}, 'I accept this for this agent'),
            ),
          ),
        h(
          'details',
          { id: 'strengths' },
          h('summary', {}, 'Strengths per step'),
          h(
            'div',
            { className: 'three' },
            STRENGTHS.map(([key, label]) =>
              h(
                'label',
                { className: 'f' },
                label,
                h(
                  'select',
                  { id: `strength-${key}`, value: settings.strengths[key], onchange: (e) => app.save({ strengths: { ...settings.strengths, [key]: e.target.value } }) },
                  ['thrifty', 'balanced', 'best'].map((word) => h('option', { value: word }, word[0].toUpperCase() + word.slice(1))),
                ),
              ),
            ),
          ),
        ),
      ),
  );
}

function command(app, project, draft, which, key, label, hint) {
  const tried = draft[`tried-${which}`];
  const trying = draft[`trying-${which}`];
  const run = () =>
    busy(app, draft, `trying-${which}`, async () => {
      // What was typed is saved before it is tried.
      await app.save({ [key]: document.getElementById(key).value }, project.name);
      try {
        draft[`tried-${which}`] = await app.api.tryCommand(project.name, which, draft.checkName ?? '');
      } catch (words) {
        draft[`tried-${which}`] = { ok: false, words: String(words) };
      }
    });
  return h(
    'div',
    { className: 'stack tight' },
    h('label', { className: 'f', for: key }, label),
    hint && h('p', { className: 'sm mut' }, hint),
    h(
      'div',
      { className: 'add' },
      h('input', { type: 'text', id: key, value: project.settings[key], oninput: (e) => app.save({ [key]: e.target.value }) }),
      h('button', { type: 'button', id: `try-${which}`, className: 'btn', 'aria-label': `Try the ${label.toLowerCase()}`, disabled: !!trying, onclick: run }, 'Try it'),
    ),
    which === 'single' &&
      h(
        'label',
        { className: 'f sm' },
        'One test’s name, to try it with ({test} stands for it)',
        h('input', { type: 'text', id: 'check-name', value: draft.checkName ?? '', oninput: (e) => (draft.checkName = e.target.value) }),
      ),
    h(
      'div',
      { id: `result-${which}`, role: 'status' },
      trying && h('p', { className: 'msg mut' }, 'Trying it in XSI’s copy…'),
      !trying && tried && h('pre', { className: `msg ${tried.ok ? 'good' : 'bad'}` }, tried.words),
    ),
  );
}

function privateFiles(app, project, draft) {
  const { settings, name } = project;
  const set = (files) =>
    app.call(async () => {
      const done = await app.api.privateFiles(name, files);
      draft.refused = done.refused;
      app.keep(done.project);
    });
  const pick = async () => {
    const picked = await app.call(() => app.api.pickInProject(name, false));
    if (picked?.length) await set([...new Set([...settings.privateFiles, ...picked])]);
  };
  return h(
    'div',
    { className: 'stack tight' },
    h('h3', {}, 'Private files'),
    h('p', { className: 'sm mut' }, 'The agent can read and use any file you add here, such as .env. They are never committed.'),
    settings.privateFiles.length === 0 && h('p', { className: 'sm mut' }, 'None picked.'),
    h(
      'div',
      { className: 'row' },
      settings.privateFiles.map((file) =>
        h('span', { className: 'chip' }, file, h('button', { type: 'button', className: 'icon', 'aria-label': `Remove ${file}`, onclick: () => set(settings.privateFiles.filter((f) => f !== file)) }, '×')),
      ),
      h('button', { type: 'button', id: 'pick-private', className: 'btn', onclick: pick }, 'Pick private files'),
    ),
    h('div', { role: 'alert' }, draft.refused?.map((words) => h('p', { className: 'msg bad' }, words))),
  );
}

function versionPart(app, project, draft) {
  const { settings } = project;
  const { versions } = draft;
  if (!versions) return null;
  const files = [...new Set([...versions.files, ...settings.versionFiles])];
  const { changelog } = settings;
  return h(
    'div',
    { className: 'stack tight', id: 'version-part' },
    h('h3', {}, 'Version and changelog'),
    h('p', { className: 'sm mut' }, files.length === 0 ? 'No file holds the project’s version, so versions are left alone.' : 'Tick the files that hold the project’s version. With none ticked, versions are left alone.'),
    files.map((file) =>
      h(
        'label',
        {},
        h('input', {
          type: 'checkbox',
          id: `version-${file}`,
          checked: settings.versionFiles.includes(file),
          onchange: (e) => app.save({ versionFiles: e.target.checked ? [...settings.versionFiles, file] : settings.versionFiles.filter((f) => f !== file) }),
        }),
        h('span', {}, file),
      ),
    ),
    !versions.changelog &&
      (changelog === 'not-asked'
        ? h(
            'div',
            { className: 'row', id: 'changelog-ask' },
            h('span', {}, 'This project has no changelog. Start one?'),
            h('button', { type: 'button', id: 'changelog-start', className: 'btn', onclick: () => app.save({ changelog: 'start' }) }, 'Start one'),
            h('button', { type: 'button', id: 'changelog-leave', className: 'btn', onclick: () => app.save({ changelog: 'leave-alone' }) }, 'No'),
          )
        : h(
            'p',
            { className: 'sm mut' },
            changelog === 'start' ? 'XSI starts a changelog. ' : 'No changelog is kept. ',
            h('button', { type: 'button', className: 'link', onclick: () => app.save({ changelog: 'not-asked' }) }, 'Change'),
          )),
  );
}

export function projectStep(app, project) {
  const { settings, name } = project;
  const draft = app.draft(name);
  load(app, name, draft);
  const branches = [...new Set([settings.mainBranch, ...(draft.branches ?? [])])];
  const branch = async (value) => {
    await app.save({ mainBranch: value }, name);
    Object.assign(draft, { loaded: false, checks: null });
    app.render();
  };
  return [
    h('h2', {}, 'Project'),
    h(
      'div',
      { className: 'two' },
      h('label', { className: 'f' }, 'Project folder', h('input', { type: 'text', id: 'folder', value: settings.folder, readonly: true })),
      h(
        'label',
        { className: 'f' },
        'Start from branch',
        h('select', { id: 'branch', value: settings.mainBranch, onchange: (e) => branch(e.target.value) }, branches.map((b) => h('option', { value: b }, b))),
      ),
    ),
    checks(draft),
    agentPart(app, project, draft),
    h('h2', {}, 'Getting it ready'),
    command(app, project, draft, 'setup', 'setupCommand', 'Setup command', 'Runs in XSI’s own copy before every run.'),
    h(
      'div',
      { className: 'row' },
      h('label', {}, h('input', { type: 'checkbox', id: 'setup-confirmed', checked: settings.setupConfirmed, onchange: (e) => app.save({ setupConfirmed: e.target.checked }) }), h('span', {}, 'This setup command is right')),
      h('label', {}, h('input', { type: 'checkbox', id: 'setup-none', checked: settings.setupNoneNeeded, onchange: (e) => app.save({ setupNoneNeeded: e.target.checked }) }), h('span', {}, 'No setup is needed')),
    ),
    command(app, project, draft, 'check', 'checkCommand', 'Check command', 'Runs all the project’s checks.'),
    command(app, project, draft, 'single', 'singleCheckCommand', 'Single-check command', 'Runs one check by itself.'),
    privateFiles(app, project, draft),
    versionPart(app, project, draft),
  ];
}

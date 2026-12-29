// The judging page: a reading column (the plain account, the changed files by
// area, what to check) and a rail that stays in view and walks three steps:
// anything flagged, see it for yourself, decide.
import { h, dialogHead } from '../dom.js';
import { clock } from './run.js';

const TAGS = { overruled: 'Overruled', notChallenged: 'Not challenged', marked: 'Marked', choice: 'Choice', routine: 'Routine' };
const REASONS = [
  ['wrong-idea', 'Wrong idea (never tried again)'],
  ['badly-built', 'Good idea, badly built (goes to your ideas)'],
  ['not-now', 'Not now (kept with the leftovers)'],
  ['skipped', 'Reject without a reason (never tried again)'],
];
const files = (n) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** What the page remembers of one run while the window is open. */
const memory = (app, name, run) => (app.draft(name)[`run-${run}`] ??= { ticked: new Set(), diffs: {}, version: '' });

const list = (title, items) => items.length > 0 && h('section', { className: 'card stack tight' }, h('h2', {}, title), h('ul', {}, items.map((words) => h('li', { className: 'item' }, h('div', {}, words)))));
const part = (title, items) => items.length > 0 && h('div', { className: 'stack tight' }, h('h3', { className: 'label' }, title), h('ul', {}, items.map((words) => h('li', { className: 'item' }, h('div', {}, words)))));
const counts = (added, removed) => h('span', { className: 'num' }, h('span', { className: 'a' }, `+${added}`), ' ', h('span', { className: 'r' }, `\u2212${removed}`));

function choice(c) {
  const { challenge } = c;
  return h(
    'li',
    { className: `item choice ${c.group}` },
    h(
      'div',
      { className: 'stack tight' },
      h('p', {}, h('span', { className: 'chip' }, TAGS[c.group] ?? c.group), ' ', h('span', { className: 'sm mut' }, c.step), c.mark && h('span', { className: 'sm' }, ` ${c.mark}`)),
      h('p', {}, h('strong', {}, c.question)),
      h(
        'div',
        { className: challenge ? 'two' : 'stack tight' },
        h('div', {}, h('p', {}, `Chosen: ${c.answer}`), h('p', { className: 'sm mut' }, c.why)),
        challenge &&
          h(
            'div',
            {},
            h('p', {}, `Against it (${challenge.strength}): ${challenge.argument}`),
            challenge.better && h('p', { className: 'sm' }, `Better: ${challenge.better}`),
            challenge.decision && h('p', { className: 'sm mut' }, `The answer was ${challenge.decision}.`, challenge.reason ? ` ${challenge.reason}` : ''),
          ),
      ),
    ),
  );
}

/** Everything that wants a second look; drawn only for a run with doubts or routine choices. */
function checkThis(data) {
  const { choices } = data;
  if (!data.flag && !choices.length) return null;
  const open = choices.filter((c) => c.group !== 'routine');
  const routine = choices.filter((c) => c.group === 'routine');
  return h(
    'section',
    { className: 'card stack tight', id: 'check-this' },
    h('h2', { id: 'check-this-title', tabindex: -1 }, 'Check this'),
    !data.flag && open.length === 0 && h('p', { className: 'mut' }, 'No choice stands out.'),
    part('Dropped by a repair', data.dropped),
    part('Warnings left over', data.warnings.map((w) => `${w.phase}: ${w.text}`)),
    part('Not sure about', data.unsure),
    h('ul', {}, open.map(choice)),
    routine.length > 0 && h('details', { id: 'routine' }, h('summary', {}, `Routine choices (${routine.length})`), h('ul', {}, routine.map(choice))),
  );
}

// A long list would push the rest of the page out of sight.
function outside(changes) {
  const all = h('ul', {}, changes.map((words) => h('li', {}, words)));
  return changes.length > 20 ? h('details', { id: 'outside' }, h('summary', {}, `Show all ${changes.length} changes`), all) : all;
}

async function readDiff(app, name, run, file, key) {
  const mine = memory(app, name, run);
  if (mine.diffs[key]) return;
  mine.diffs[key] = true;
  app.render();
  try {
    const [{ drawDiff }, text] = await Promise.all([import('../vendor/diff/diff-view.js'), app.api.fileDiff(name, run, file.path)]);
    app.nodes.set(key, { node: drawDiff({ id: key, diff: file.path, text }, null) });
  } catch (words) {
    app.error(words);
  }
  mine.diffs[key] = false;
  app.render();
}

function fileFold(app, name, run, file, n) {
  const key = `diff|${name}|${run}|${file.path}|${file.added}|${file.removed}`;
  return h(
    'li',
    {},
    h(
      'details',
      { id: `file-${run}-${n}`, className: 'file', ontoggle: (e) => e.target.open && !app.nodes.has(key) && readDiff(app, name, run, file, key) },
      h('summary', {}, h('span', { className: 'path' }, file.path), h('span', { className: 'sm mut' }, ` ${file.status} `), counts(file.added, file.removed)),
      app.nodes.has(key) ? h('div', { 'data-keep': key }) : memory(app, name, run).diffs[key] && h('p', { className: 'msg mut' }, 'Reading the changes…'),
    ),
  );
}

/** The groups the run wrote (or XSI's split by kind), each with its files; a diff is read when its fold is first opened. */
function groups(app, name, data) {
  const { run } = data;
  if (data.filesError) return h('p', { className: 'msg bad', id: 'files-error' }, data.filesError);
  const byPath = new Map(data.files.map((f) => [f.path, f]));
  const found = (path) => byPath.get(path) ?? { path, status: '', added: 0, removed: 0 };
  let n = 0;
  return [
    data.groupsBy === 'xsi' && data.groups.length > 0 && h('p', { className: 'msg mut', id: 'groups-by-xsi' }, 'This run did not group its files, so they are split by kind.'),
    h(
      'div',
      { id: 'groups' },
      data.groups.map((group, i) => {
        const all = group.files.map(found);
        return h(
          'details',
          { className: 'grp', id: `group-${i}`, open: i === 0 },
          h(
            'summary',
            {},
            h('span', { className: 'grp-name' }, group.name),
            h('span', { className: 'grp-count num' }, `${files(all.length)} `, counts(all.reduce((s, f) => s + f.added, 0), all.reduce((s, f) => s + f.removed, 0))),
            group.line && h('span', { className: 'grp-line' }, group.line),
          ),
          h('ul', { className: 'grp-files' }, all.map((file) => fileFold(app, name, run, file, n++))),
        );
      }),
    ),
  ];
}

/* ------------------------------------------------------- the infographic */

/** The page the agent drew, over the whole window, in a frame where nothing runs and nothing is loaded. */
async function seeInfographic(app, name, run) {
  const page = await app.call(() => app.api.infographic(name, run));
  if (!page || app.page !== 'judge' || app.current !== name || app.run !== run) return;
  const key = `infographic|${name}|${run}`;
  // Same origin without scripts: this page can hear Esc in it, and it can do nothing.
  const frame = h('iframe', { sandbox: 'allow-same-origin', srcdoc: page, title: `Infographic of run ${run}` });
  frame.addEventListener('load', () => frame.contentDocument?.addEventListener('keydown', (event) => event.key === 'Escape' && app.close()));
  app.nodes.set(key, { node: frame });
  app.ask(() => [dialogHead(`Run ${run} of ${name}`, () => app.close()), h('div', { id: 'infographic', 'data-keep': key })], undefined, { full: true });
}

/* ------------------------------------------------------------- approving */

// Approved since it was ticked, a run has to be ticked again to be included.
const tickOf = (other) => (other.approved ? `again-${other.run}` : other.run);
// Only runs that still wait: one judged since it was ticked has no box to untick.
const runsOf = (data, mine) => [data.run, ...data.otherRuns.filter((other) => mine.ticked.has(tickOf(other))).map((other) => other.run)].sort((a, b) => a - b);

/** After a judgment the tab moves to the next run that waits, if there is one. */
function afterJudgment(app, name, run) {
  const next = app.shown().data?.nextRun;
  if (next != null && app.page === 'judge' && app.current === name && app.run === run) app.go('judge', name, next);
}

/** The plan at once, then the agent's suggestion, which takes a while. */
async function prepare(app, name, data) {
  const mine = memory(app, name, data.run);
  const runs = runsOf(data, mine);
  const seq = (mine.seq = (mine.seq ?? 0) + 1);
  const late = () => seq !== mine.seq;
  Object.assign(mine, { plan: null, planError: null, suggestion: mine.askedFor === String(runs) ? mine.suggestion : null, suggestError: null, asking: false, outcome: null });
  app.paint();
  try {
    const plan = await app.api.approvalPlan(name, runs);
    if (late()) return;
    mine.plan = plan;
  } catch (words) {
    if (!late()) mine.planError = String(words);
    return app.paint();
  }
  if (mine.plan.needs.length || mine.suggestion) return app.paint();
  mine.asking = true;
  app.paint();
  try {
    const suggestion = await app.api.suggestRelease(name, runs);
    if (late()) return;
    Object.assign(mine, { suggestion, plan: suggestion.plan, askedFor: String(runs) });
  } catch (words) {
    if (late()) return;
    mine.suggestError = String(words);
  }
  mine.asking = false;
  app.paint();
}

async function approve(app, name, data) {
  const mine = memory(app, name, data.run);
  if (mine.busy) return;
  const version = mine.version.trim() || mine.suggestion?.version || null;
  Object.assign(mine, { busy: true, outcome: null });
  app.paint();
  const outcome = await app.call(() => app.api.approveRuns(name, runsOf(data, mine), mine.branch ?? mine.plan.branch, version, mine.suggestion?.release ?? null));
  mine.busy = false;
  if (outcome) {
    mine.outcome = outcome;
    if (outcome.ok) mine.done = outcome;
    // A panel closed while it worked comes back with what happened.
    if (!app.panel) openPanel(app, name, data);
  }
  app.paint();
  await app.reload();
}

async function send(app, mine, work) {
  mine.sending = true;
  mine.said = null;
  app.paint();
  mine.said = await app.call(work);
  mine.sending = false;
  app.paint();
}

function approved(app, name, run, mine) {
  const { done } = mine;
  const press = (id, label, work) => h('button', { type: 'button', id, className: 'btn', disabled: !!mine.sending, onclick: () => send(app, mine, work) }, label);
  return [
    h('div', { className: 'banner good', role: 'status' }, h('p', { className: 'banner-title' }, `Approved on the branch ${done.branch}${done.version ? `, version ${done.version}` : ''}.`)),
    done.places.length > 0 && h('ul', { id: 'places' }, done.places.map((p) => h('li', { className: 'sm' }, `${p.file}: ${p.what}`))),
    done.unfilled.map((words) => h('p', { className: 'msg bad' }, words)),
    h(
      'div',
      { className: 'row' },
      done.canPush && press('push', 'Push it', () => app.api.pushBranch(name, done.branch)),
      done.canPullRequest && press('pull-request', 'Open a pull request', () => app.api.openPullRequest(name, done.branch)),
      h(
        'button',
        {
          type: 'button',
          id: 'approve-close',
          className: 'btn',
          onclick: () => {
            app.close();
            afterJudgment(app, name, run);
          },
        },
        'Close',
      ),
    ),
    mine.said && h('p', { className: 'msg', role: 'status' }, mine.said),
  ];
}

function approveForm(app, name, data, mine) {
  const { plan, suggestion, outcome } = mine;
  const ready = plan && !plan.needs.length && !mine.asking && !mine.busy;
  const tick = (other, on) => {
    if (on) mine.ticked.add(tickOf(other));
    else mine.ticked.delete(tickOf(other));
    void prepare(app, name, data);
  };
  return [
    data.otherRuns.filter((other) => !other.approved || mine.ticked.has(tickOf(other)) || plan?.needs.some((n) => n.needs.includes(other.run))).map((other) =>
      h(
        'label',
        {},
        h('input', { type: 'checkbox', id: `also-${other.run}`, checked: mine.ticked.has(tickOf(other)), disabled: !!mine.busy, onchange: (e) => tick(other, e.target.checked) }),
        h('span', {}, other.approved ? `Include run ${other.run} again (approved already, not in main yet): ${other.idea ?? ''}` : `Also approve run ${other.run}: ${other.idea ?? ''}`),
      ),
    ),
    mine.planError && h('p', { className: 'msg bad' }, mine.planError),
    plan?.needs.map((n) => h('p', { className: 'msg bad', role: 'alert' }, n.needs.map((run) => `Run ${n.run} needs run ${run}: tick it too.`).join(' '))),
    plan?.mainNote && h('p', { className: 'msg' }, plan.mainNote),
    mine.asking && h('p', { className: 'msg mut', role: 'status' }, 'Asking the agent what kind of change this is…'),
    mine.suggestError && h('p', { className: 'msg bad' }, `No suggestion came back: ${mine.suggestError} You can still approve with a version of your own.`),
    suggestion &&
      h(
        'div',
        { id: 'suggestion', className: 'stack tight' },
        h('p', {}, suggestion.version ? `Suggested version: ${suggestion.version} (${suggestion.change}). ${suggestion.why}` : `A ${suggestion.change} change. ${suggestion.why}`),
        suggestion.breaks && h('p', { className: 'warning', id: 'breaks' }, 'This breaks something that worked before.'),
      ),
    h('label', { className: 'f' }, 'Branch', h('input', { type: 'text', id: 'approve-branch', value: mine.branch ?? plan?.branch ?? '', disabled: !!mine.busy, oninput: (e) => (mine.branch = e.target.value) })),
    h('label', { className: 'f' }, 'Another version (optional)', h('input', { type: 'text', id: 'approve-version', value: mine.version, disabled: !!mine.busy, oninput: (e) => (mine.version = e.target.value) })),
    mine.busy && h('p', { className: 'msg mut', role: 'status' }, 'Making the branch and running the checks…'),
    outcome && !outcome.ok && h('p', { className: 'msg bad', role: 'alert' }, outcome.why, outcome.offerAfterRun ? ' Try again when the run ends.' : ''),
    h(
      'div',
      { className: 'row' },
      h('button', { type: 'button', id: 'approve-go', className: 'btn pri', disabled: !ready, onclick: () => approve(app, name, data) }, outcome?.offerAfterRun ? 'Try again' : 'Approve'),
      h('button', { type: 'button', id: 'approve-close', className: 'btn', onclick: () => app.close() }, 'Close'),
    ),
  ];
}

function openPanel(app, name, data) {
  const mine = memory(app, name, data.run);
  app.ask(
    () => [dialogHead(`Approve run ${data.run} of ${name}`), mine.done ? approved(app, name, data.run, mine) : approveForm(app, name, data, mine)],
    () => mine.done && afterJudgment(app, name, data.run),
  );
}

/* ------------------------------------------------------------- rejecting */

async function reject(app, name, run, approved) {
  const newer = await app.call(() => app.api.newerRuns(name, run));
  if (!newer) return;
  const answer = async (reason) => {
    app.close();
    await app.call(async () => {
      await app.api.rejectRun(name, run, reason);
      // Put back, it is judged anew: what its approval said no longer holds.
      Object.assign(memory(app, name, run), { done: null, outcome: null, said: null, plan: null, suggestion: null, askedFor: null });
    });
    await app.reload();
    afterJudgment(app, name, run);
  };
  const names = newer.length === 1 ? `Run ${newer[0]} is newer and touches the same files.` : `Runs ${newer.join(', ')} are newer and touch the same files.`;
  app.ask(() => [
    dialogHead(`Reject run ${run} of ${name}`),
    newer.length > 0 && h('p', { className: 'why', id: 'newer' }, names),
    approved && h('p', { id: 'approved-branch' }, 'It is approved already. The branch it was approved onto stays as it is.'),
    REASONS.map(([reason, label]) => h('button', { type: 'button', id: `reject-${reason}`, className: 'btn', onclick: () => answer(reason) }, label)),
    h('button', { type: 'button', id: 'reject-cancel', className: 'btn quiet', autofocus: true, onclick: () => app.close() }, 'Cancel'),
  ]);
}

/* ---------------------------------------------------------- the try copy */

async function tryIt(app, name, run) {
  const mine = memory(app, name, run);
  if (mine.trying) return;
  Object.assign(mine, { trying: true, tryAt: Date.now() });
  app.render();
  await app.call(() => app.api.tryRun(name, run));
  mine.trying = false;
  await app.reload();
}

async function act(app, work) {
  await app.call(work);
  await app.reload();
}

async function copyPath(app, mine, path) {
  try {
    await navigator.clipboard.writeText(path);
  } catch (words) {
    return app.error(words);
  }
  mine.copied = true;
  app.render();
  setTimeout(() => {
    mine.copied = false;
    app.render();
  }, 3000);
}

function copyControls(app, name, run, copy, mine) {
  return [
    h(
      'div',
      { className: 'try-path' },
      h('span', { id: 'try-path', className: 'path' }, copy.path),
      h('button', { type: 'button', id: 'copy-path', className: 'btn', onclick: () => copyPath(app, mine, copy.path) }, 'Copy path'),
      h('button', { type: 'button', id: 'open-folder', className: 'btn', onclick: () => void app.call(() => app.api.openTry(name, run)) }, 'Open folder'),
      h('button', { type: 'button', id: 'remove-copy', className: 'btn quiet', onclick: () => act(app, () => app.api.removeTry(name, run)) }, 'Remove copy'),
    ),
    h('p', { id: 'copied', className: 'sm', role: 'status' }, mine.copied ? 'Copied' : ''),
  ];
}

function trying(app, name, data, mine) {
  const { run } = data;
  const copy = data.tryCopy;
  const state = copy?.state ?? (mine.trying ? 'settingUp' : null);
  if (state === 'settingUp') {
    const at = copy ? (app.shown().at ?? Date.now()) : mine.tryAt;
    const secs = copy?.secs ?? 0;
    return [
      h(
        'div',
        { className: 'try-row' },
        h('span', { className: 'spin', 'aria-hidden': 'true' }),
        h('strong', {}, 'Setting up the copy…'),
        h('span', { id: 'try-time', className: 'sm mut counting', 'data-secs': secs, 'data-at': at }, clock(secs + (Date.now() - at) / 1000)),
        h('button', { type: 'button', id: 'cancel-try', className: 'btn', onclick: () => act(app, () => app.api.cancelTry(name, run)) }, 'Cancel'),
      ),
      copy?.setupCommand && h('p', { className: 'sm mut' }, 'Running ', h('span', { className: 'path' }, copy.setupCommand), '. The folder opens when it is done.'),
    ];
  }
  if (state === 'ready' || state === 'setupFailed') {
    return [
      h('p', {}, h('strong', {}, state === 'ready' ? 'The copy is ready to try' : 'Setup did not finish')),
      state === 'setupFailed' && h('p', { id: 'setup-failed', className: 'sm' }, 'The folder is open, but the setup did not finish. Run it there yourself to see why.'),
      state === 'setupFailed' && copy.setupCommand && h('p', { id: 'setup-command', className: 'path' }, copy.setupCommand),
      copyControls(app, name, run, copy, mine),
      h('p', { id: 'never-kept', className: 'sm mut' }, state === 'ready' ? 'Changes you make in this copy are never kept. It is removed when you approve or reject the run.' : 'Changes you make in this copy are never kept.'),
    ];
  }
  if (state === 'cannotRemove') {
    return [
      h('p', { id: 'cannot-remove', className: 'sm' }, 'The folder is in use and could not be removed.'),
      h('div', { className: 'try-path' }, h('span', { id: 'try-path', className: 'path' }, copy.path), h('button', { type: 'button', id: 'remove-copy', className: 'btn', onclick: () => act(app, () => app.api.removeTry(name, run)) }, 'Try again')),
    ];
  }
  return h(
    'div',
    { className: 'try-row' },
    h('button', { type: 'button', id: 'try-it', className: 'btn', onclick: () => tryIt(app, name, run) }, 'Try it'),
    h('span', { className: 'sm mut' }, 'Makes a throwaway copy of the project at this run, sets it up and opens the folder.'),
  );
}

/* -------------------------------------------------------------- the rail */

function toCheckThis() {
  const card = document.getElementById('check-this');
  if (!card) return;
  card.scrollIntoView({ block: 'start' });
  document.getElementById('check-this-title').focus();
}

function rail(app, name, data, isApproved) {
  const mine = memory(app, name, data.run);
  const open = () => {
    openPanel(app, name, data);
    if (!mine.done && !mine.busy) void prepare(app, name, data);
  };
  const rejecting = (id = 'reject', label = 'Reject') => h('button', { type: 'button', id, className: 'btn', onclick: () => reject(app, name, data.run, !data.waiting) }, label);
  const flagged = data.flag
    ? h('a', { href: '#check-this', id: 'to-check-this', className: 'btn flag', onclick: (e) => (e.preventDefault(), toCheckThis()) }, data.flag.words, ' ', h('u', {}, 'See them'))
    : h('p', {}, 'Nothing. No choice stands out and no warning is left.');
  const waiting = data.waiting && !isApproved;
  return h(
    'aside',
    { className: 'rail', id: 'rail', 'aria-labelledby': 'rail-title' },
    h('h2', { id: 'rail-title' }, 'Your judgment'),
    h(
      'ol',
      { className: 'rail-steps' },
      h('li', { id: 'rail-flag', className: 'rail-step' }, h('h3', { className: 'label' }, '1. Anything flagged?'), flagged),
      h(
        'li',
        { id: 'rail-try', className: 'rail-step' },
        h('h3', { className: 'label' }, '2. See it for yourself'),
        data.builtOn && h('p', { id: 'built-on', className: 'sm' }, data.builtOn.words),
        isApproved
          ? h('p', { id: 'copy-removed', className: 'sm mut' }, 'The copy made for trying was removed when you approved.')
          : data.waiting
            ? trying(app, name, data, mine)
            : h('p', { className: 'sm mut' }, 'Trying it is for a run that waits for your judgment.'),
      ),
      h(
        'li',
        { id: 'rail-decide', className: 'rail-step' },
        h('h3', { className: 'label' }, waiting ? '3. Decide' : '3. Decided'),
        waiting && [
          h('div', { className: 'stack tight' }, h('button', { type: 'button', id: 'approve', className: 'btn pri', onclick: open }, 'Approve'), h('p', { className: 'sm mut' }, 'Approve puts the change on a new branch in your project.')),
          data.canReject && h('div', { className: 'stack tight' }, rejecting(), h('p', { className: 'sm mut' }, 'Reject asks why, so XSI learns from it.')),
          data.waitingCount > 0 &&
            data.nextRun != null &&
            h('button', { type: 'button', id: 'more-wait', className: 'link', onclick: () => app.go('judge', name, data.nextRun) }, `${data.waitingCount} more ${data.waitingCount === 1 ? 'run waits' : 'runs wait'}`),
        ],
        !waiting && [
          isApproved ? h('p', {}, 'This run is approved and not in main yet.') : h('p', { role: 'status', id: 'status' }, data.status),
          h('button', { type: 'button', id: 'back-to-project', className: 'btn', onclick: () => app.open(name) }, `Back to ${name}`),
        ],
      ),
    ),
  );
}

/* ----------------------------------------------------------- the reading */

function banner(app, name, data) {
  const mine = memory(app, name, data.run);
  const { done } = mine;
  return h(
    'div',
    { className: 'banner good', id: 'approved-banner' },
    h(
      'div',
      { className: 'stack tight' },
      h('p', { className: 'banner-title', role: 'status', id: 'status' }, data.status || 'Approved.'),
      done && h('p', { className: 'sm' }, `It is on the branch ${done.branch}${done.version ? `, as version ${done.version}` : ''}. Nothing was merged for you.`),
    ),
    h(
      'div',
      { className: 'row' },
      done && h('button', { type: 'button', id: 'show-approved', className: 'btn', onclick: () => openPanel(app, name, data) }, 'Show what was approved'),
      data.canReject && h('button', { type: 'button', id: 'reject', className: 'btn', onclick: () => reject(app, name, data.run, !data.waiting) }, 'Reject after all'),
    ),
  );
}

function account(data) {
  const { account: words } = data;
  return h(
    'section',
    { className: 'card stack', id: 'what' },
    h('h2', {}, 'What changed'),
    words.missing
      ? [h('p', { className: 'sm mut', id: 'account-missing' }, 'This run wrote no plain account. Below is the agent’s own summary.'), h('p', {}, data.summary ?? 'The run wrote no summary.')]
      : [
          h('div', { className: 'stack tight', id: 'different' }, h('h3', { className: 'label' }, 'What is different'), h('p', {}, words.different)),
          h('div', { className: 'stack tight', id: 'where' }, h('h3', { className: 'label' }, 'Where to look'), h('p', {}, words.whereToLook)),
        ],
    data.goal && h('p', { className: 'sm mut', id: 'goal' }, `Goal: ${data.goal}`),
    data.ending && h('p', { className: 'sm' }, data.ending),
  );
}

function reading(app, name, data, isApproved) {
  const notes = data.notes.length > 0 || data.outside.length > 0;
  const total = data.files.length;
  return h(
    'div',
    { className: 'reading', id: 'reading' },
    data.idea && h('p', { id: 'idea' }, h('strong', {}, 'The idea: '), data.idea),
    data.infographic && h('div', {}, h('button', { type: 'button', id: 'see-infographic', className: 'btn', onclick: () => seeInfographic(app, name, data.run) }, 'See the infographic')),
    isApproved && banner(app, name, data),
    data.changedSinceBuilt && h('p', { className: 'warning', id: 'changed-mark' }, 'This run changed since it was built.'),
    account(data),
    h(
      'section',
      { className: 'card stack tight files', id: 'files' },
      h('div', { className: 'top' }, h('h2', {}, 'Changed files, by area'), !data.filesError && h('span', { className: 'sm mut num' }, `${files(total)} `, counts(data.files.reduce((s, f) => s + f.added, 0), data.files.reduce((s, f) => s + f.removed, 0)))),
      groups(app, name, data),
    ),
    checkThis(data),
    notes &&
      h(
        'section',
        { className: 'card stack tight', id: 'notes' },
        h('h2', {}, 'Notes'),
        data.notes.map((words) => h('p', {}, words)),
        data.outside.length > 0 && [h('p', {}, h('strong', {}, 'Something changed in your own folder. Was that you?')), outside(data.outside)],
      ),
    list('Approve will still add', data.stillToAdd),
    h('p', { className: 'sm mut', id: 'footer' }, data.footer),
  );
}

export function judgeScreen(app, project) {
  const { name } = project;
  const { data, error } = app.shown();
  const isApproved = !!data && ((!data.waiting && data.canReject) || !!memory(app, name, data.run).done);
  return h(
    'div',
    { className: 'screen', id: 'judge-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Run ${app.run} of ${name}`),
    error && h('p', { className: 'msg bad' }, error),
    !data && !error && h('p', { className: 'mut' }, 'Reading the run…'),
    data && h('div', { className: 'judge-cols' }, reading(app, name, data, isApproved), rail(app, name, data, isApproved)),
  );
}

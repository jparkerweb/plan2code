// The judging page, doubts first: nothing to worry about sits below the changed
// files, and Approve and Reject stay in view.
import { h } from '../dom.js';

const TAGS = { overruled: 'Overruled', notChallenged: 'Not challenged', marked: 'Marked', choice: 'Choice', routine: 'Routine' };
const REASONS = [
  ['wrong-idea', 'Wrong idea (never tried again)'],
  ['badly-built', 'Good idea, badly built (goes to your ideas)'],
  ['not-now', 'Not now (kept with the leftovers)'],
  ['skipped', 'Reject without a reason (never tried again)'],
];

/** What the page remembers of one run while the window is open. */
const memory = (app, name, run) => (app.draft(name)[`run-${run}`] ??= { ticked: new Set(), diffs: {}, version: '' });

const list = (title, items) => items.length > 0 && h('section', { className: 'card stack tight' }, h('h2', {}, title), h('ul', {}, items.map((words) => h('li', { className: 'item' }, h('div', {}, words)))));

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

function checkThis(choices) {
  if (!choices.length) return null;
  const open = choices.filter((c) => c.group !== 'routine');
  const routine = choices.filter((c) => c.group === 'routine');
  return h(
    'section',
    { className: 'card stack tight', id: 'check-this' },
    h('h2', {}, 'Check this'),
    open.length === 0 && h('p', { className: 'mut' }, 'No choice stands out.'),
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

function files(app, name, data) {
  const { run } = data;
  if (data.filesError) return h('p', { className: 'msg bad', id: 'files-error' }, data.filesError);
  return h(
    'details',
    { id: `files-${run}`, className: 'card files' },
    h('summary', {}, `Changed files (${data.files.length})`),
    data.files.map((file, i) => {
      const key = `diff|${name}|${run}|${file.path}|${file.added}|${file.removed}`;
      const drawn = app.nodes.has(key);
      return h(
        'details',
        { id: `file-${run}-${i}`, ontoggle: (e) => e.target.open && !app.nodes.has(key) && readDiff(app, name, run, file, key) },
        h('summary', {}, h('span', { className: 'path' }, file.path), h('span', { className: 'sm mut' }, ` ${file.status}, +${file.added} -${file.removed}`)),
        drawn ? h('div', { 'data-keep': key }) : memory(app, name, run).diffs[key] && h('p', { className: 'msg mut' }, 'Reading the changes…'),
      );
    }),
  );
}

/* ------------------------------------------------------------- approving */

// Approved since it was ticked, a run has to be ticked again to be included.
const tickOf = (other) => (other.approved ? `again-${other.run}` : other.run);
// Only runs that still wait: one judged since it was ticked has no box to untick.
const runsOf = (data, mine) => [data.run, ...data.otherRuns.filter((other) => mine.ticked.has(tickOf(other))).map((other) => other.run)].sort((a, b) => a - b);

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

function approved(app, name, mine) {
  const { done } = mine;
  const press = (id, label, work) => h('button', { type: 'button', id, className: 'btn', disabled: !!mine.sending, onclick: () => send(app, mine, work) }, label);
  return [
    h('p', { className: 'msg good', role: 'status' }, `Approved on the branch ${done.branch}${done.version ? `, version ${done.version}` : ''}.`),
    done.places.length > 0 && h('ul', { id: 'places' }, done.places.map((p) => h('li', { className: 'sm' }, `${p.file}: ${p.what}`))),
    done.unfilled.map((words) => h('p', { className: 'msg bad' }, words)),
    h(
      'div',
      { className: 'row' },
      done.canPush && press('push', 'Push it', () => app.api.pushBranch(name, done.branch)),
      done.canPullRequest && press('pull-request', 'Open a pull request', () => app.api.openPullRequest(name, done.branch)),
      h('button', { type: 'button', id: 'approve-close', className: 'btn', onclick: () => app.close() }, 'Close'),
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
  app.ask(() => [h('h2', { id: 'dialog-title' }, `Approve run ${data.run} of ${name}`), mine.done ? approved(app, name, mine) : approveForm(app, name, data, mine)]);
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
  };
  const names = newer.length === 1 ? `Run ${newer[0]} is newer and touches the same files.` : `Runs ${newer.join(', ')} are newer and touch the same files.`;
  app.ask(() => [
    h('h2', { id: 'dialog-title' }, `Reject run ${run} of ${name}`),
    newer.length > 0 && h('p', { className: 'why', id: 'newer' }, names),
    approved && h('p', { id: 'approved-branch' }, 'It is approved already. The branch it was approved onto stays as it is.'),
    REASONS.map(([reason, label]) => h('button', { type: 'button', id: `reject-${reason}`, className: 'btn', onclick: () => answer(reason) }, label)),
    h('button', { type: 'button', id: 'reject-cancel', className: 'btn quiet', autofocus: true, onclick: () => app.close() }, 'Cancel'),
  ]);
}

/* -------------------------------------------------------------- the page */

function bar(app, name, data) {
  const mine = memory(app, name, data.run);
  const open = () => {
    openPanel(app, name, data);
    if (!mine.done && !mine.busy) void prepare(app, name, data);
  };
  const rejecting = data.canReject && h('button', { type: 'button', id: 'reject', className: 'btn', onclick: () => reject(app, name, data.run, !data.waiting) }, 'Reject');
  return h(
    'div',
    { className: 'bar', role: 'group', 'aria-label': 'Your judgment' },
    data.waiting
      ? [
          h('button', { type: 'button', id: 'approve', className: 'btn pri', onclick: open }, 'Approve'),
          rejecting,
        ]
      : [
          h('p', { role: 'status', id: 'status' }, data.status),
          mine.done && h('button', { type: 'button', id: 'show-approved', className: 'btn', onclick: () => openPanel(app, name, data) }, 'Show what was approved'),
          rejecting,
        ],
  );
}

function body(app, name, data) {
  const notes = data.notes.length > 0 || data.outside.length > 0;
  return [
    h(
      'section',
      { className: 'card stack tight', id: 'what' },
      h('h2', {}, 'What changed'),
      data.idea && h('p', {}, data.idea),
      h('p', {}, data.summary ?? 'The run wrote no summary.'),
      data.goal && h('p', { className: 'sm mut' }, `It serves the goal: ${data.goal}`),
      data.ending && h('p', { className: 'sm' }, data.ending),
    ),
    data.changedSinceBuilt && h('p', { className: 'warning', id: 'changed-mark' }, 'This run changed since it was built.'),
    list('Dropped by a repair', data.dropped),
    list('Warnings left over', data.warnings.map((w) => `${w.phase}: ${w.text}`)),
    list('Not sure about', data.unsure),
    checkThis(data.choices),
    notes &&
      h(
        'section',
        { className: 'card stack tight', id: 'notes' },
        h('h2', {}, 'Notes'),
        data.notes.map((words) => h('p', {}, words)),
        data.outside.length > 0 && [h('p', {}, h('strong', {}, 'Something changed in your own folder. Was that you?')), outside(data.outside)],
      ),
    list('Approve will still add', data.stillToAdd),
    files(app, name, data),
    h('p', { className: 'sm mut', id: 'footer' }, data.footer),
    bar(app, name, data),
  ];
}

export function judgeScreen(app, project) {
  const { name } = project;
  const { data, error } = app.shown();
  return h(
    'div',
    { className: 'screen', id: 'judge-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Run ${app.run} of ${name}`),
    error && h('p', { className: 'msg bad' }, error),
    !data && !error && h('p', { className: 'mut' }, 'Reading the run…'),
    data && body(app, name, data),
  );
}

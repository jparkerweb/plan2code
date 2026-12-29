// Set-aside, rejected and failed runs: try again, put back, copy the specs, or
// delete them for good.
import { h } from '../dom.js';

const size = (bytes) => (bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

async function work(app, name, words, call, said) {
  const draft = app.draft(name);
  if (draft.keptBusy) return;
  Object.assign(draft, { keptBusy: words, keptSaid: null });
  app.render();
  const done = await app.call(call);
  draft.keptBusy = null;
  if (done !== undefined && said) draft.keptSaid = said(done);
  app.render();
  await app.reload();
}

function askDelete(app, name, runs) {
  app.confirm(
    runs.length === 1 ? 'Delete this run for good?' : `Delete these ${runs.length} runs for good?`,
    [...runs.map((r) => `Run ${r.run}: ${r.idea ?? 'no idea named'} (${size(r.size)})`), 'The log entry stays, and so do the run’s commits, under refs/xsi/ in your project.'],
    'Delete',
    () => {
      for (const r of runs) app.draft(name).keptTicked.delete(r.run);
      void work(app, name, 'Deleting…', () => app.api.deleteKept(name, runs.map((r) => r.run)));
    },
    'Keep',
  );
}

export function keptScreen(app, project) {
  const { name } = project;
  const draft = app.draft(name);
  const ticked = (draft.keptTicked ??= new Set());
  const { data, error } = app.shown();
  const chosen = (data ?? []).filter((r) => ticked.has(r.run));
  const tick = (run, on) => {
    if (on) ticked.add(run);
    else ticked.delete(run);
    app.render();
  };
  const row = (r) => {
    const button = (id, label, act) => h('button', { type: 'button', id: `${id}-${r.run}`, className: 'btn', 'aria-label': `${label}: run ${r.run}`, disabled: !!draft.keptBusy, onclick: act }, label);
    return h(
      'li',
      { className: 'card stack tight', id: `run-row-${r.run}` },
      h('label', {}, h('input', { type: 'checkbox', id: `kept-${r.run}`, checked: ticked.has(r.run), onchange: (e) => tick(r.run, e.target.checked) }), h('strong', {}, `Run ${r.run} · ${r.kind} · ${size(r.size)}`)),
      r.idea && h('p', {}, r.idea),
      h('p', { className: 'sm mut' }, r.reason),
      h(
        'div',
        { className: 'row' },
        r.canTryAgain && button('try', 'Try again', () => work(app, name, `Trying run ${r.run} again…`, () => app.api.tryAgain(name, r.run))),
        r.canPutBack && button('back', 'Put back', () => work(app, name, `Putting run ${r.run} back…`, () => app.api.putBack(name, r.run))),
        r.hasSpec && button('copy', 'Copy to my project', () => work(app, name, 'Copying…', () => app.api.copySpec(name, r.run), (folder) => `Copied to ${folder}`)),
        button('delete', 'Delete', () => askDelete(app, name, [r])),
      ),
    );
  };
  return h(
    'div',
    { className: 'screen', id: 'kept-screen' },
    h('h1', { id: 'page-title', tabindex: -1 }, `Kept runs of ${name}`),
    error && h('p', { className: 'msg bad' }, error),
    !data && !error && h('p', { className: 'mut' }, 'Reading the kept runs…'),
    h('div', { role: 'status' }, draft.keptBusy && h('p', { className: 'msg mut' }, draft.keptBusy), draft.keptSaid && h('p', { className: 'msg good' }, draft.keptSaid)),
    data?.length === 0 && h('p', { className: 'mut' }, 'Nothing is kept.'),
    data?.length > 0 && [
      h('div', {}, h('button', { type: 'button', id: 'delete-ticked', className: 'btn', disabled: !chosen.length || !!draft.keptBusy, onclick: () => askDelete(app, name, chosen) }, 'Delete ticked')),
      h('ul', { className: 'stack' }, data.map(row)),
    ],
  );
}

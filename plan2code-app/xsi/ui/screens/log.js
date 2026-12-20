// The log of one project, newest first, with the leftover ideas beside it.
import { h } from '../dom.js';

/** A count, one line or several, shown under a label. */
function count(value, label) {
  if (typeof value === 'number') return value > 0 && h('p', { className: 'sm' }, `${label}: ${value}`);
  return lines(value).map((words) => h('p', { className: 'sm' }, `${label}: ${words}`));
}
const lines = (value) => (Array.isArray(value) ? value : value ? [value] : []);

async function then(app, call) {
  await app.call(call);
  await app.reload();
}

function entry(app, name, e, warning) {
  const title = [`Run ${e.run}`, e.ending, e.when, e.length].filter(Boolean).join(' · ');
  const ask = () => app.confirm(`Delete the entry of run ${e.run}?`, [warning], 'Delete', () => void then(app, () => app.api.deleteEntry(name, e.run)), 'Keep');
  return h(
    'li',
    { className: 'card stack tight' },
    h('h3', {}, title),
    e.idea && h('p', {}, e.idea),
    e.why && h('p', { className: 'sm mut' }, e.why),
    !e.oneLine &&
      h(
        'details',
        { id: `entry-${e.run}` },
        h('summary', {}, 'The whole entry'),
        e.goal && h('p', { className: 'sm' }, `Goal: ${e.goal}`),
        e.summary && h('p', {}, e.summary),
        count(e.checkThis, 'Check this'),
        count(e.warnings, 'Warnings'),
        e.mainNote && h('p', { className: 'sm' }, e.mainNote),
        lines(e.changes).map((words) => h('p', { className: 'sm' }, words)),
        e.steps.length > 0 &&
          h(
            'table',
            {},
            h('tr', {}, ['Step', 'Time', 'Figure'].map((word) => h('th', { scope: 'col' }, word))),
            e.steps.map((s) => h('tr', {}, h('td', {}, s.step), h('td', {}, s.time), h('td', {}, s.figure ?? ''))),
          ),
        e.total && h('p', { className: 'sm' }, `Total: ${e.total}`),
      ),
    h('div', {}, h('button', { type: 'button', id: `delete-entry-${e.run}`, className: 'btn quiet', 'aria-label': `Delete the entry of run ${e.run}`, onclick: ask }, 'Delete entry')),
  );
}

function leftovers(app, name, items) {
  return h(
    'section',
    { className: 'card stack', id: 'leftovers', 'aria-label': 'Leftovers' },
    h('h2', {}, 'Leftovers'),
    items.length === 0 && h('p', { className: 'mut' }, 'None.'),
    h(
      'ul',
      {},
      items.map((item, i) => {
        const move = () => then(app, () => app.api.moveLeftover(name, item.idea));
        const ask = () => app.confirm('Delete this leftover?', [item.idea], 'Delete', () => void then(app, () => app.api.deleteLeftover(name, item.idea)), 'Keep');
        return h(
          'li',
          { className: 'item' },
          h(
            'div',
            { className: 'stack tight' },
            h('p', {}, item.idea),
            h('p', { className: 'sm mut' }, [item.goal, item.reason, item.run != null && `Run ${item.run}`].filter(Boolean).join(' · ')),
            h(
              'div',
              { className: 'row' },
              h('button', { type: 'button', id: `move-leftover-${i}`, className: 'btn', 'aria-label': `Move to my ideas: ${item.idea}`, onclick: move }, 'Move to my ideas'),
              h('button', { type: 'button', id: `delete-leftover-${i}`, className: 'btn quiet', 'aria-label': `Delete: ${item.idea}`, onclick: ask }, 'Delete'),
            ),
          ),
        );
      }),
    ),
  );
}

export function logScreen(app, project) {
  const { name } = project;
  const draft = app.draft(name);
  const { data, error } = app.shown();
  const save = async () => {
    draft.savedTo = null;
    draft.savedTo = await app.call(() => app.api.saveLog(name));
    app.render();
  };
  return h(
    'div',
    { className: 'screen', id: 'log-screen' },
    h('div', { className: 'top' }, h('h1', { id: 'page-title', tabindex: -1 }, `Log of ${name}`), h('button', { type: 'button', id: 'save-log', className: 'btn', onclick: save }, 'Save as a file')),
    h('div', { role: 'status' }, draft.savedTo && h('p', { className: 'msg good' }, `Saved to ${draft.savedTo}`)),
    error && h('p', { className: 'msg bad' }, error),
    !data && !error && h('p', { className: 'mut' }, 'Reading the log…'),
    data?.usual && h('p', { className: 'why', id: 'usual' }, data.usual),
    data &&
      h(
        'div',
        { className: 'beside' },
        data.entries.length === 0 ? h('p', { className: 'mut' }, 'No run yet.') : h('ul', { className: 'stack', id: 'entries' }, data.entries.map((e) => entry(app, name, e, data.deleteWarning))),
        leftovers(app, name, data.leftovers),
      ),
  );
}

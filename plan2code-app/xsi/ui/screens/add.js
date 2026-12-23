// Add a project: pick its folder, see the checks, and go on to the four steps.
import { h } from '../dom.js';

export function addScreen(app) {
  const draft = app.draft(null);
  const add = async (folder) => {
    if (!folder.trim() || draft.busy) return;
    Object.assign(draft, { folder, busy: true, problems: [] });
    app.render();
    const added = await app.call(() => app.api.addProject(folder));
    draft.busy = false;
    if (added?.name) {
      app.drafts.delete(null);
      await app.added(added.name);
      return;
    }
    draft.problems = added?.problems ?? [];
    app.render();
  };
  return h(
    'div',
    { className: 'screen', id: 'add-screen' },
    h('h1', {}, 'Add a project'),
    h('p', { className: 'mut' }, 'XSI works in its own copy, on the XSI branch. Nothing reaches your branch without you.'),
    h(
      'section',
      { className: 'card stack' },
      h('label', { className: 'f', for: 'new-folder' }, 'Project folder'),
      h(
        'div',
        { className: 'add' },
        h('input', {
          type: 'text',
          id: 'new-folder',
          value: draft.folder ?? '',
          oninput: (e) => (draft.folder = e.target.value),
          onkeydown: (e) => e.key === 'Enter' && add(e.target.value),
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'btn',
            id: 'pick-folder',
            onclick: async () => {
              const folder = await app.call(() => app.api.pickFolder());
              if (folder) await add(folder);
            },
          },
          'Pick a folder',
        ),
      ),
      h('div', {}, h('button', { type: 'button', id: 'add-folder', className: 'btn pri', disabled: !!draft.busy, onclick: () => add(document.getElementById('new-folder').value) }, 'Add this folder')),
      draft.busy && h('p', { className: 'msg mut', role: 'status' }, 'Checking the folder, git and Node…'),
      h(
        'div',
        { role: 'alert' },
        (draft.problems ?? []).map((words) => h('p', { className: 'msg bad' }, words)),
      ),
    ),
  );
}

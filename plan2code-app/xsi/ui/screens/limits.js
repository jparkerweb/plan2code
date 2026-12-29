// Step 3, Limits: how long, how much, what is off-limits, and how the person
// likes things done.
import { h } from '../dom.js';

const NUMBERS = [
  ['hours', 'Hours a run may take'],
  ['phases', 'Phases an idea may need'],
  ['waitingRuns', 'Runs that may wait for your approval'],
];

export function limitsStep(app, project) {
  const { settings, name } = project;
  const files = settings.offLimitsFiles;
  const pick = async (folders) => {
    const picked = await app.call(() => app.api.pickInProject(name, folders));
    if (picked?.length) await app.save({ offLimitsFiles: [...new Set([...files, ...picked])] }, name);
  };
  return [
    h('h2', {}, 'Limits'),
    h(
      'div',
      { className: 'three' },
      NUMBERS.map(([key, label]) =>
        h(
          'label',
          { className: 'f' },
          label,
          h('input', {
            type: 'number',
            min: 1,
            id: `limit-${key}`,
            value: settings.limits[key],
            onchange: (e) => app.save({ limits: { ...settings.limits, [key]: Math.max(1, Math.round(Number(e.target.value)) || 1) } }),
          }),
        ),
      ),
    ),
    h(
      'div',
      { className: 'stack tight' },
      h('h3', {}, 'Off-limits files and folders'),
      h('p', { className: 'sm mut' }, 'XSI checks these itself.'),
      h(
        'div',
        { className: 'row' },
        files.map((file) =>
          h('span', { className: 'chip' }, file, h('button', { type: 'button', className: 'icon', 'aria-label': `Remove ${file}`, onclick: () => app.save({ offLimitsFiles: files.filter((f) => f !== file) }) }, '×')),
        ),
        h('button', { type: 'button', id: 'pick-files', className: 'btn', onclick: () => pick(false) }, 'Pick files'),
        h('button', { type: 'button', id: 'pick-folders', className: 'btn', onclick: () => pick(true) }, 'Pick folders'),
      ),
    ),
    h(
      'label',
      { className: 'f' },
      'Off-limits in words',
      h('span', { className: 'sm mut' }, 'The agent is told this. XSI cannot check it. One sentence on each line.'),
      h('textarea', { id: 'off-words', value: settings.offLimitsSentences.join('\n'), onchange: (e) => app.save({ offLimitsSentences: e.target.value.split('\n') }) }),
    ),
    h(
      'label',
      { className: 'f' },
      'How you like things done',
      h('span', { className: 'sm mut' }, 'Optional. The agent reads this when it has to answer a question for you.'),
      h('textarea', { id: 'note', value: settings.note, oninput: (e) => app.save({ note: e.target.value }) }),
    ),
    h(
      'div',
      { className: 'row' },
      h('label', {}, h('input', { type: 'checkbox', id: 'notifications', checked: settings.notifications, onchange: (e) => app.save({ notifications: e.target.checked }) }), h('span', {}, 'Notify me when something needs me')),
      h('label', {}, h('input', { type: 'checkbox', id: 'commit-line', checked: settings.commitLine, onchange: (e) => app.save({ commitLine: e.target.checked }) }), h('span', {}, 'Name XSI in commits')),
    ),
  ];
}

// Step 4, When it runs, and turning the project on.
import { h } from '../dom.js';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SHORTEST = 30;
// pathfinder/questions/14-what-xsi-may-do-alone.md, word for word.
const WARNING = [
  'XSI runs an agent on this computer with nobody watching and with its permission prompts turned off. It works in its own copy of your project, is told what it may not do, and has its work checked. The easy ways to push or publish are blocked.',
  'This is not a wall. The agent can still read and change anything your account can, and what it reads is sent to the company behind the agent. Only add projects you trust, and keep a backup of anything you cannot lose.',
];
// What the button says for the first thing still missing.
const BUTTON = {
  goal: 'Add a goal to turn on',
  warning: 'Tick "I understand" to turn on',
  services: 'Accept the connected services to turn on',
  agentTest: 'Pass the agent test to turn on',
  setup: 'Confirm the setup to turn on',
  schedule: 'Set a schedule to turn on',
};

function scheduleFields(app, project) {
  const saved = project.settings.schedule;
  const draft = app.draft(project.name);
  // The half not in use keeps what was set, so switching back loses nothing.
  if (saved?.kind === 'set-times') draft.setTimes = saved;
  if (saved?.kind === 'repeat') draft.repeat = saved;
  const setTimes = draft.setTimes ?? { kind: 'set-times', days: DAYS.slice(0, 5), times: ['02:00:00'] };
  const minutes = draft.repeat?.minutes ?? 360;
  const unit = draft.unit ?? (minutes % 60 === 0 ? 'hours' : 'minutes');
  const amount = unit === 'hours' ? minutes / 60 : minutes;
  const times = setTimes.times.map((t) => t.slice(0, 5));
  const saveTimes = (days, next) => app.save({ schedule: { kind: 'set-times', days, times: next.filter(Boolean).map((t) => `${t}:00`) } });
  const saveRepeat = (count, per) => {
    draft.unit = per;
    const next = Math.max(SHORTEST, Math.round(Number(count) * (per === 'hours' ? 60 : 1)) || SHORTEST);
    draft.repeat = { kind: 'repeat', minutes: next };
    app.save({ schedule: { kind: 'repeat', minutes: next } });
  };
  return [
    h('label', {}, h('input', { type: 'radio', name: 'kind', id: 'kind-times', checked: saved?.kind === 'set-times', onchange: () => app.save({ schedule: setTimes }) }), h('span', {}, 'At set times')),
    saved?.kind === 'set-times' &&
      h(
        'div',
        { className: 'row' },
        DAYS.map((day) =>
          h(
            'label',
            { className: 'day' },
            h('input', {
              type: 'checkbox',
              id: `day-${day}`,
              checked: setTimes.days.includes(day),
              onchange: (e) => saveTimes(e.target.checked ? [...setTimes.days, day] : setTimes.days.filter((d) => d !== day), times),
            }),
            h('span', {}, day),
          ),
        ),
        times.map((time, i) =>
          h('input', {
            type: 'time',
            id: `time-${i}`,
            'aria-label': `Time ${i + 1}`,
            value: time,
            // Empty while a new time is typed: the old one stands until then.
            onchange: (e) => e.target.value && saveTimes(setTimes.days, times.map((old, at) => (at === i ? e.target.value : old))),
            onblur: (e) => e.target.value || (e.target.value = time),
          }),
        ),
        h('button', { type: 'button', id: 'add-time', className: 'btn', onclick: () => saveTimes(setTimes.days, [...times, '12:00']) }, 'Add a time'),
        times.length > 1 && h('button', { type: 'button', id: 'drop-time', className: 'btn quiet', onclick: () => saveTimes(setTimes.days, times.slice(0, -1)) }, 'Remove the last time'),
      ),
    h(
      'div',
      { className: 'row' },
      h('label', {}, h('input', { type: 'radio', name: 'kind', id: 'kind-repeat', checked: saved?.kind === 'repeat', onchange: () => saveRepeat(amount, unit) }), h('span', {}, 'Repeat every')),
      h('input', { type: 'number', id: 'repeat-amount', min: 1, 'aria-label': 'How many', value: amount, onchange: (e) => saveRepeat(e.target.value, unit) }),
      h('select', { id: 'repeat-unit', 'aria-label': 'Unit', value: unit, onchange: (e) => saveRepeat(amount, e.target.value) }, h('option', { value: 'hours' }, 'hours'), h('option', { value: 'minutes' }, 'minutes')),
      h('span', { className: 'sm mut' }, '30 minutes is the shortest'),
    ),
  ];
}

// Where each missing thing is put right.
const FIELD = {
  goal: ['new-goal'],
  warning: ['understand'],
  services: ['services-box'],
  agentTest: ['test-again', 'agent'],
  setup: ['setup-confirmed'],
  schedule: ['kind-times'],
};

export function scheduleStep(app, project, go) {
  const { settings, name, missing, firstRun } = project;
  const first = missing[0];
  // What finished runs showed to be usual, beside the schedule.
  const draft = app.draft(name);
  if (!draft.usualAsked) {
    draft.usualAsked = true;
    queueMicrotask(async () => {
      let usual = null;
      try {
        usual = (await app.api.logView(name)).usual;
      } catch {
        // The log page says why it cannot be read.
      }
      if (usual === (draft.usual ?? null)) return;
      draft.usual = usual;
      app.render();
    });
  }
  const turnOn = () => (first ? go(first.step, FIELD[first.key]) : app.call(async () => app.keep(await app.api.setOn(name, true))));
  return [
    h('h2', {}, 'When it runs'),
    scheduleFields(app, project),
    draft.usual && h('p', { className: 'sm mut', id: 'usual' }, draft.usual),
    h('label', {}, h('input', { type: 'checkbox', id: 'catch-up', checked: settings.catchUp, onchange: (e) => app.save({ catchUp: e.target.checked }) }), h('span', {}, 'Catch up after a missed turn')),
    h('p', { className: 'why', id: 'first-run', role: 'status' }, firstRun ? `First run: ${firstRun}, if the computer is on.` : 'No run is scheduled yet.'),
    h('p', { className: 'sm' }, 'A run can use a lot of what your agent allows.'),
    h(
      'div',
      { className: 'warning', id: 'warning' },
      WARNING.map((words) => h('p', {}, words)),
      h('label', {}, h('input', { type: 'checkbox', id: 'understand', checked: settings.ticked.warning, onchange: (e) => app.save({ ticked: { ...settings.ticked, warning: e.target.checked } }) }), h('span', {}, 'I understand')),
    ),
    !settings.on &&
      h(
        'div',
        { className: 'stack tight' },
        // Not disabled while something is missing: pressing goes there.
        h('div', {}, h('button', { type: 'button', id: 'turn-on', className: 'btn pri', onclick: turnOn }, first ? BUTTON[first.key] : 'Save and turn on')),
        missing.length > 0 && h('ul', { className: 'sm mut', id: 'missing' }, missing.map((m) => h('li', {}, m.words))),
      ),
  ];
}

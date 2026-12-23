// The frame of the four steps. The same four parts are the project's settings
// later, so every step is reachable by its number.
import { h } from '../dom.js';
import { projectStep } from './project.js';
import { improveStep } from './improve.js';
import { limitsStep } from './limits.js';
import { scheduleStep } from './schedule.js';

const STEPS = ['Project', 'What to improve', 'Limits', 'When it runs'];
const DRAW = [projectStep, improveStep, limitsStep, scheduleStep];

/** `field` lists the ids to focus, the first one there; else the step's tab. */
function goTo(app, step, field = []) {
  app.step = step;
  app.render();
  [...field, `step-${step}`].map((id) => document.getElementById(id)).find((e) => e && !e.disabled)?.focus();
}

export function stepsScreen(app, project) {
  const { settings } = project;
  const go = (step, field) => goTo(app, step, field);
  const back = app.step > 1 && STEPS[app.step - 2];
  const next = app.step < 4 && STEPS[app.step];
  return h(
    'div',
    { className: 'screen', id: 'steps-screen' },
    h(
      'header',
      { className: 'top' },
      h('div', {}, h('h1', { id: 'page-title', tabindex: -1 }, settings.on ? `XSI settings for ${project.name}` : `Set up XSI for ${project.name}`), h('p', { className: 'mut' }, 'XSI works in its own copy, on the XSI branch. Nothing reaches your branch without you.')),
      settings.on &&
        h(
          'div',
          { className: 'row' },
          h('span', { className: 'msg good' }, 'XSI is on for this project.'),
          h('button', { type: 'button', id: 'turn-off', className: 'btn', onclick: () => app.call(async () => app.keep(await app.api.setOn(project.name, false))) }, 'Turn off'),
        ),
    ),
    project.running && h('p', { className: 'why', role: 'status' }, 'A run is going. Changes count from the next run; schedule changes count at once.'),
    h(
      'div',
      { className: 'steps', role: 'group', 'aria-label': 'Steps' },
      STEPS.map((title, i) =>
        h('button', { type: 'button', id: `step-${i + 1}`, 'aria-current': app.step === i + 1 && 'step', onclick: () => go(i + 1) }, `${i + 1}. ${title}`),
      ),
    ),
    h(
      'section',
      { className: 'card stack', id: `panel-${app.step}`, 'aria-label': STEPS[app.step - 1] },
      DRAW[app.step - 1](app, project, go),
      h(
        'div',
        { className: 'top' },
        back ? h('button', { type: 'button', id: 'back', className: 'btn', onclick: () => go(app.step - 1) }, `Back to ${back.toLowerCase()}`) : h('span'),
        next && h('button', { type: 'button', id: 'next', className: 'btn pri', onclick: () => go(app.step + 1) }, `Next: ${next.toLowerCase()}`),
      ),
    ),
  );
}

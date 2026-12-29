// Building elements, and putting a freshly built screen over the one shown
// without losing what is being typed. Handlers are element properties (not
// listeners), so morph() can carry them over to the element it keeps: a
// handler reads its element from the event, never from a variable.
const HANDLERS = ['onclick', 'oninput', 'onchange', 'onblur', 'onkeydown', 'ontoggle'];
const PROPERTIES = new Set(['value', 'checked', 'disabled', ...HANDLERS]);

export function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  const later = [];
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    // A property handler that returns false cancels the event (a keydown would
    // swallow the key), so what a handler returns is dropped.
    if (HANDLERS.includes(key)) later.push([key, (event) => void value(event)]);
    else if (PROPERTIES.has(key)) later.push([key, value]);
    else element.setAttribute(key === 'className' ? 'class' : key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  // After the children, so a select's value finds its option.
  for (const [key, value] of later) element[key] = value;
  return element;
}

/** The one head of a dialog; with `onClose` it also holds a Close button. */
export function dialogHead(title, onClose) {
  return h('div', { className: 'top' }, h('h2', { id: 'dialog-title' }, title), onClose && h('button', { type: 'button', id: 'dialog-close', className: 'btn quiet', onclick: onClose }, 'Close'));
}

export function morph(old, next) {
  if (old.nodeName !== next.nodeName || (old.id || '') !== (next.id || '') || old.type !== next.type) {
    old.replaceWith(next);
    return;
  }
  if (old.nodeType === Node.TEXT_NODE) {
    if (old.data !== next.data) old.data = next.data;
    return;
  }
  // A slot for something drawn elsewhere (a terminal, a diff) is left alone.
  if (old.dataset.keep !== undefined && old.dataset.keep === next.dataset.keep) return;
  // Whether a fold is open is the person's choice, not the screen's.
  const kept = old.nodeName === 'DETAILS' ? 'open' : null;
  for (const { name } of [...old.attributes]) if (name !== kept && !next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (name !== kept && old.getAttribute(name) !== value) old.setAttribute(name, value);
  for (const handler of HANDLERS) old[handler] = next[handler];
  const before = [...old.childNodes];
  const after = [...next.childNodes];
  after.forEach((child, i) => (i < before.length ? morph(before[i], child) : old.append(child)));
  before.slice(after.length).forEach((child) => child.remove());
  if (old.nodeName === 'INPUT') {
    old.checked = next.checked;
    if (old !== document.activeElement && !['checkbox', 'radio'].includes(old.type)) old.value = next.value;
  } else if (old.nodeName === 'TEXTAREA') {
    if (old !== document.activeElement) old.value = next.value;
  } else if (old.nodeName === 'SELECT') {
    old.value = next.value;
  }
  if ('disabled' in old) old.disabled = next.disabled;
}

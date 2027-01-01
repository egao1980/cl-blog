// page.js -- The page's own script. The program, its history and its debugger are in Lisp
// (../src/program.lisp): this draws the tree that comes over ui-wire and sends back what the
// person does. Two things only the page can do: keep the history in the browser, and end a
// world whose evaluation does not end.
'use strict';

// What check.js reads.
window.results = { readyMs: null, treeMs: null, memoryMiB: null, lisp: null,
                   fromCache: !!navigator.serviceWorker?.controller };

const HISTORY = 'web-worker-repl.history'; // localStorage: the texts, newest first
const STOPPED = 'web-worker-repl.stopped'; // sessionStorage: the text whose world was ended
const PATIENCE_MS = 1000;

const app = document.getElementById('app');
const lisp = pwa.start();
const view = new WireView({ minor: 2, principal: 'page', reports: [['change', 'value']] });
const channel = WireView.portChannel((text) => lisp.call('wire', text).catch(broken));

// Storage may be forbidden, or hold anything.
function stored(storage, key, fallback) {
  try { return JSON.parse(window[storage].getItem(key)) ?? fallback; } catch { return fallback; }
}
function store(storage, key, value) {
  try { window[storage].setItem(key, JSON.stringify(value)); } catch { /* not kept */ }
}

// ---- An evaluation that does not end ----
// Lisp computes in the worker's only thread. While it does, it takes no message, so nothing
// drawn by Lisp can stop it. A reload ends the worker and starts a new world.

let evaluating = null; // its text
let since = null; // when the evaluation that goes on began
const bar = document.createElement('div');
bar.id = 'busy';
bar.setAttribute('role', 'status');
bar.hidden = true;
const words = document.createElement('span');
const button = document.createElement('button');
button.type = 'button';
button.textContent = 'Stop it and start a new world';
button.addEventListener('click', () => {
  if (since !== null) store('sessionStorage', STOPPED, evaluating);
  location.reload();
});
bar.append(words, button);
app.after(bar);

setInterval(() => {
  if (since === null) return;
  const seconds = Math.floor((performance.now() - since) / 1000);
  bar.hidden = (performance.now() - since) < PATIENCE_MS;
  words.textContent = `Lisp has been evaluating for ${seconds} s and cannot be interrupted. A new world has the history, and nothing you defined.`;
}, 250);

function broken(error) {
  console.error(error);
  since = null;
  words.textContent = 'This world has ended. A new one has the history, and nothing you defined.';
  button.textContent = 'Start a new world';
  bar.hidden = false;
}

// ---- What Lisp says: a text is a message of the wire ----

lisp.onpost = (said) => {
  if (typeof said === 'string') {
    channel.deliver(said);
    view.pump();
    return;
  }
  if ('history' in said) { store('localStorage', HISTORY, said.history); return; }
  if ('evaluating' in said) evaluating = said.evaluating;
  since = 'idle' in said ? null : performance.now();
  if (since === null) bar.hidden = true;
};

// ---- The tree as DOM ----

const field = () => app.querySelector('.ui-text-input input[data-form]');
let entries = 0;
let debugging = false;

view.onchange = () => queueMicrotask(() => {
  for (const input of app.querySelectorAll('.ui-text-input input:not([autocapitalize])')) {
    // A phone must not turn quotes and capitals of a program into others.
    for (const name of ['autocapitalize', 'autocorrect', 'autocomplete']) input.setAttribute(name, 'off');
    input.spellcheck = false;
    if (!input.closest('.ui-stack:has(> .ui-heading)')) { input.dataset.form = ''; input.focus(); }
  }
  // The debugger has gone, and the button or field that had the focus with it.
  const stop = !!app.querySelector('.ui-stack > .ui-heading');
  if (debugging && !stop && document.activeElement === document.body) field()?.focus();
  debugging = stop;
  const transcript = app.querySelector('.ui-item-list');
  if (transcript && transcript.textContent.length !== entries) {
    entries = transcript.textContent.length;
    transcript.scrollTop = transcript.scrollHeight;
  }
  if (transcript) window.results.treeMs ??= performance.now();
});

const press = (key) => view.fire(['main', 'input', key], 'click');
app.addEventListener('keydown', (event) => {
  if (event.target !== field() || event.isComposing) return;
  const key = { ArrowUp: 'older', ArrowDown: 'newer' }[event.key];
  if (!key) return;
  event.preventDefault();
  press(key);
});
app.addEventListener('click', (event) => {
  if (event.target.closest('.ui-button') && !event.target.closest('.ui-stack:has(> .ui-heading)')) field()?.focus();
});

WireDom.mount(view, app);
const stopped = stored('sessionStorage', STOPPED, null);
try { sessionStorage.removeItem(STOPPED); } catch { /* there is none */ }
const typedBefore = stored('localStorage', HISTORY, []).filter((text) => typeof text === 'string');
lisp.call('earlier-world', { history: typedBefore, stopped }).catch(broken);
view.connect(channel);
lisp.ready.then(({ value, memoryMiB }) => {
  Object.assign(window.results, { readyMs: performance.now(), lisp: value, memoryMiB });
});

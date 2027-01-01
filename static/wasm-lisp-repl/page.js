// page.js -- The page's own script. The program, its history and its debugger are in Lisp
// (../src/program.lisp): this draws the tree that comes over ui-wire and sends back what the
// person does. What only the page can do: keep the history in the browser, have the worker keep
// the saved image, and end a world whose evaluation does not end.
'use strict';

// What check.js reads.
window.results = { readyMs: null, treeMs: null, memoryMiB: null, lisp: null,
                   fromCache: !!navigator.serviceWorker?.controller };

const HISTORY = 'web-worker-repl.history'; // localStorage: the texts, newest first
const STOPPED = 'web-worker-repl.stopped'; // sessionStorage: the text whose world was ended
const PATIENCE_MS = 1000;
const IMAGE_PATIENCE_MS = 5000; // for saving an image, and for one to draw its first tree

// ?fresh starts the shipped world once, and leaves the saved image where it is.
const fresh = location.search === '?fresh';
if (fresh) history.replaceState(null, '', location.pathname);

const app = document.getElementById('app');
const lisp = pwa.start({}, { savedWorld: !fresh });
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
function barButton(text, go) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', () => {
    if (since !== null) store('sessionStorage', STOPPED, evaluating);
    go();
  });
  return button;
}
const startAgain = barButton('', () => location.reload());
const startFresh = barButton('Start a new world', () => location.assign('?fresh'));
bar.append(words, startAgain, startFresh);
app.after(bar);

// What a reload starts from.
const hasImage = () => ['started', 'saved', 'kept'].includes(lisp.saved?.state);

function showBar(what, again = 'Start again') {
  const image = hasImage();
  words.textContent = `${what} ${image
    ? 'The saved image has what you defined until you saved it. A new world has nothing of it.'
    : 'A new world has the history, and nothing you defined.'}`;
  startAgain.textContent = `${again} ${image ? 'from the saved image' : 'with a new world'}`;
  startFresh.hidden = !image;
  bar.hidden = false;
}

let ended = false;
let saving = null; // when it began
setInterval(() => {
  if (ended) return;
  const busyMs = since === null ? 0 : performance.now() - since;
  if (busyMs >= PATIENCE_MS) {
    showBar(`Lisp has been evaluating for ${Math.floor(busyMs / 1000)} s and cannot be interrupted.`, 'Stop it and start');
  } else if (saving !== null && performance.now() - saving > IMAGE_PATIENCE_MS) {
    showBar('Lisp is still saving the image.', 'Stop it and start');
  } else if (lisp.saved?.state === 'started' && window.results.treeMs === null && performance.now() > IMAGE_PATIENCE_MS) {
    showBar('The saved image has started, but shows nothing yet.');
  } else {
    bar.hidden = true;
  }
}, 250);

function broken(error) {
  console.error(error);
  since = null;
  ended = true;
  showBar('This world has ended.');
}

// ---- The saved image ----

const imageForLisp = () => {
  const { state, savedAt, bytes, problem } = lisp.saved ?? { state: 'unavailable' };
  return { state, bytes, problem,
           savedAt: savedAt && new Date(savedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) };
};

function changeImage(request) {
  if (request === 'restore') { location.reload(); return; }
  if (request === 'fresh') { location.assign('?fresh'); return; }
  const began = saving = performance.now();
  (request === 'save' ? lisp.saveWorld() : lisp.forgetWorld())
    .then(() => null, (error) => error.message)
    .then((refusal) => {
      saving = null;
      window.results[`${request}Ms`] = performance.now() - began;
      return lisp.call('image', { image: imageForLisp(), refusal });
    })
    .catch(broken);
}

// ---- What Lisp says: a text is a message of the wire ----

lisp.onpost = (said) => {
  if (typeof said === 'string') {
    channel.deliver(said);
    view.pump();
    return;
  }
  if ('history' in said) { store('localStorage', HISTORY, said.history); return; }
  if ('image' in said) { changeImage(said.image); return; }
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
lisp.ready.then(({ value, memoryMiB }) => {
  Object.assign(window.results, { readyMs: performance.now(), lisp: value, memoryMiB });
  lisp.call('earlier-world', { history: typedBefore, stopped, image: imageForLisp() }).catch(broken);
  view.connect(channel);
});

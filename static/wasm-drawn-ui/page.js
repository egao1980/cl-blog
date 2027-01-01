// The page: starts Lisp, hands it the canvas, and lets renderedUi carry what the person does.
// It knows no widget. window.results is for check-app.js.
'use strict';

const $ = (id) => document.getElementById(id);
const results = { firstFrameMs: null, frames: 0, errors: [], memoryMiB: null,
                  fromCache: !!navigator.serviceWorker?.controller };
window.results = results;

// The programs of ui-protocol's gallery, which are made for its tests, in words.
const TITLES = { counter: 'Counter', form: 'Form', todo: 'To-do list', browser: 'Tabs and a table', windows: 'Menus and dialogs',
                 clock: 'Clock', unlabelled: 'Widgets without labels', catalog: 'Long list', vocabulary: 'Many widgets', selection: 'List and tree' };

// OVER: on top of what the program had drawn.
function say(text, over = false) {
  $('status').textContent = text;
  $('status').classList.toggle('over', over);
}

const lisp = pwa.start({}, { transfer: () => ({ canvas: $('main').transferControlToOffscreen() }) });
lisp.onpost = ({ note }) => host?.note(note);
let host = null; // what renderedUi.attach gave

function failed(error) {
  console.error(error);
  results.errors.push(String(error));
  say(`This does not work: ${error.message}`, true);
}

function attach() {
  host?.detach();
  host = renderedUi.attach({
    stage: $('stage'), canvas: $('main'), name: 'main',
    call: (operation, args) => lisp.call(operation, args),
    onFrame(number) {
      results.firstFrameMs ??= performance.now();
      if (number > results.frames) say('');
      results.frames = number;
    },
    onEnded(error) {
      say(error ? `The program broke: ${error}` : 'The program has ended.', true);
      $('again').hidden = false;
    },
    onError(error) { console.error(error); results.errors.push(String(error)); },
  });
}

async function show(program) {
  await lisp.call('end'); // the old program says goodbye to the host that showed it
  $('again').hidden = true;
  results.frames = 0;
  attach();
  await lisp.call('run', { program });
}

let showing = Promise.resolve(); // one after the other
window.showProgram = (program) => {
  $('program').value = program;
  showing = showing.then(() => show(program)).catch(failed);
  return showing;
};

lisp.ready.then(async ({ memoryMiB }) => {
  results.memoryMiB = memoryMiB;
  const names = await lisp.call('programs');
  $('program').replaceChildren(...names.map((name) => new Option(TITLES[name] ?? name, name)));
  $('program').disabled = false;
  const asked = new URLSearchParams(location.search).get('program');
  $('program').addEventListener('change', () => showProgram($('program').value));
  $('again').addEventListener('click', () => showProgram($('program').value));
  await showProgram(names.includes(asked) ? asked : 'form');
}).catch(failed);

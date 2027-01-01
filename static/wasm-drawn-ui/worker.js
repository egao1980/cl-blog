const APP = {"scripts":["miser-worker.js","js/modules.js","worker-ui.js"],"world":"app.mir.gz","configuration":["config/app.toml"],"start":"web-worker-drawn-ui:start","entry":"web-worker-drawn-ui:entry","save":null,"build":"9b4f0fd5258feb14","threads":null};

// worker.js -- The Lisp side of the page: a web worker with Miser's virtual machine and the
// application's world. app-package-backend-pwa writes APP, above these lines.
//
// From the page:   { start: config, moved, skip, alone } first, MOVED what the page's transfer
//                  function gave; then { call: text }, the text of a message for Lisp;
//                  { save: id } and { forget: id } for the saved world.
// To the page:     { ready: { value, memoryMiB } } once, VALUE from the application's start
//                  function; { answer: text }; { post: value } for what Lisp says with the
//                  JavaScript function "page.post"; { log: record }; { failed: reason }.
//                  { saved } what there is of a saved world, before one starts; { done: id,
//                  saved } or { done: id, refused: reason }; { broken: reason } when the saved
//                  world does not start: the page then ends this worker and starts another.
'use strict';

let held = null; // while a saved world starts: its posts, which nobody gets if it fails

// For the application's own worker scripts.
globalThis.pwaWorker = {
  post(value) { if (held) held.push(value); else postMessage({ post: value }); }, // to lisp.onpost
  ontransfer: null, // a function of what the page moved here, called before the world starts
};

importScripts(...APP.scripts);

jsBridge.register('page.post', (value) => {
  pwaWorker.post(value);
  return null;
});

async function bytes(name) {
  const response = await fetch(name);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const contents = new Uint8Array(await response.arrayBuffer());
  // A packed file is unpacked here, unless the host sent it with Content-Encoding: gzip
  // and the browser has done so.
  if (!name.endsWith('.gz') || contents[0] !== 0x1f || contents[1] !== 0x8b) return contents;
  return through(new DecompressionStream('gzip'), contents);
}

async function through(transformer, contents) {
  const stream = new Blob([contents]).stream().pipeThrough(transformer);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---- The saved world ----
// The application's save function writes the running world to a file of the VM. It is kept
// packed in the browser's origin private file system, in one of two files: a new one is
// written into the other, and its head, which makes it count, last. So a save that is cut
// off leaves the old world. The page sees to it that only one tab has the files.

const SAVED_HEAD = 4096;
const SAVED_MAGIC = 'saved-world 1';

class SavedWorld {
  state = 'none'; // what README.md lists
  problem = null;
  #slots = [];
  #heads = [null, null];

  // Never fails: without storage the application starts all the same.
  static async open(alone) {
    const saved = new SavedWorld();
    if (!alone) return Object.assign(saved, { state: 'in-use', problem: 'Another tab has the saved world.' });
    try {
      let directory = await navigator.storage.getDirectory();
      for (const part of ['saved-worlds', encodeURIComponent(new URL('.', location.href).pathname)]) {
        directory = await directory.getDirectoryHandle(part, { create: true });
      }
      for (const name of ['a', 'b']) {
        saved.#slots.push(await SavedWorld.#access(await directory.getFileHandle(name, { create: true })));
      }
      saved.#heads = saved.#slots.map((slot) => SavedWorld.#head(slot));
      if (saved.#newest()) saved.state = saved.#newest().build === APP.build ? 'kept' : 'other-build';
    } catch (error) {
      saved.state = 'unavailable';
      saved.problem = String(error);
      saved.#slots.forEach((slot) => slot.close());
      saved.#slots = [];
    }
    return saved;
  }

  // The page is alone, but the worker of the one before it may still have the file: for some
  // milliseconds, or for seconds when it was ended in a computation.
  static async #access(file) {
    for (const end = performance.now() + 10000; ; await new Promise((next) => setTimeout(next, 10))) {
      try {
        return await file.createSyncAccessHandle();
      } catch (error) {
        if (error.name !== 'NoModificationAllowedError' || performance.now() > end) throw error;
      }
    }
  }

  static #head(slot) {
    const bytes = new Uint8Array(SAVED_HEAD);
    slot.read(bytes, { at: 0 });
    try {
      const head = JSON.parse(new TextDecoder().decode(bytes).replace(/\0+$/, ''));
      return head.magic === SAVED_MAGIC && slot.getSize() === SAVED_HEAD + head.bytes ? head : null;
    } catch { // empty, or cut off
      return null;
    }
  }

  #newest() {
    const [a, b] = this.#heads;
    return !a || b?.generation > a.generation ? b : a;
  }

  describe() {
    const { savedAt = null, bytes = null } = this.#newest() ?? {};
    return { state: this.state, savedAt, bytes, problem: this.problem };
  }

  read() {
    const head = this.#newest();
    const packed = new Uint8Array(head.bytes);
    this.#slots[this.#heads.indexOf(head)].read(packed, { at: SAVED_HEAD });
    // It checks the contents, and its own message tells a person nothing.
    return through(new DecompressionStream('gzip'), packed).catch(() => { throw new Error('the file is damaged'); });
  }

  write(packed) {
    if (this.#slots.length === 0) throw new Error(this.problem);
    const old = this.#newest();
    const into = old === null ? 0 : 1 - this.#heads.indexOf(old);
    const slot = this.#slots[into];
    const head = { magic: SAVED_MAGIC, build: APP.build, generation: (old?.generation ?? 0) + 1,
                   savedAt: new Date().toISOString(), bytes: packed.length };
    const put = (bytes, at) => {
      if (slot.write(bytes, { at }) !== bytes.length) throw new DOMException('the file is too short', 'QuotaExceededError');
      slot.flush();
    };
    this.#heads[into] = null;
    try {
      slot.truncate(0);
      put(packed, SAVED_HEAD);
      put(new TextEncoder().encode(JSON.stringify(head)), 0);
    } catch (error) {
      try { slot.truncate(0); } catch { /* it has no head */ }
      throw error.name === 'QuotaExceededError'
        ? new Error(`the browser gives this site no room for ${(packed.length / 1e6).toFixed(1)} MB more.`) : error;
    }
    this.#heads[into] = head;
    this.#empty(1 - into);
    this.state = 'saved';
    this.problem = null;
  }

  forget() {
    if (this.#slots.length === 0) throw new Error(this.problem);
    this.#empty(0);
    this.#empty(1);
    this.state = 'none';
    this.problem = null;
  }

  #empty(index) {
    this.#heads[index] = null;
    this.#slots[index].truncate(0);
    this.#slots[index].flush();
  }
}

let saved = null; // the SavedWorld, when the application has a save function

async function save() {
  const miser = await lisp;
  const path = '/saved-world.mir';
  let packed;
  try {
    const refusal = miser.call(APP.save, path);
    if (refusal !== '') throw new Error(refusal);
    packed = through(new CompressionStream('gzip'), miser.FS.readFile(path));
  } finally {
    if (miser.FS.analyzePath(path).exists) miser.FS.unlink(path);
  }
  saved.write(await packed);
}

let keeping = Promise.resolve(); // one after the other

function keep(id, work) {
  keeping = keeping.then(async () => {
    try {
      if (!saved) throw new Error('This application has no function that saves its world.');
      await work();
      postMessage({ done: id, saved: saved.describe() });
    } catch (error) {
      postMessage({ done: id, refused: error.message });
    }
  });
}

// ALONE: no other tab has the saved world. SKIP: start the shipped world, though there is a
// saved one: true, or why, when that one did not start.
async function start({ start: config, moved, skip, alone }) {
  if (moved) {
    if (!pwaWorker.ontransfer) throw new Error('the page moved something here, and no worker script sets pwaWorker.ontransfer');
    await pwaWorker.ontransfer(moved);
  }
  if (APP.save) {
    saved = await SavedWorld.open(alone);
    if (saved.state === 'kept' && !skip) saved.state = 'started';
    if (saved.state === 'kept' && typeof skip === 'string') Object.assign(saved, { state: 'broken', problem: skip });
    postMessage({ saved: saved.describe() });
  }
  if (saved?.state !== 'started') return run(config, () => bytes(APP.world));
  held = [];
  try {
    return await run(config, () => saved.read());
  } catch (error) {
    throw Object.assign(new Error(error.message), { broken: true });
  }
}

async function run(config, world) {
  const storage = globalThis.webWorkerStorage; // of web-worker-storage, when the world has it
  webWorkerHost.config = config ?? {};
  const [miser, contents, files] = await Promise.all([
    createMiser({
      ...(APP.threads ? { threads: APP.threads } : {}),
      print: (line) => console.log(line),
      printErr: (line) => console.error(line),
      hostFunctions: jsBridge.hostFunctions,
    }).then((vm) => jsBridge.attach(vm)), // octets go straight to and from the VM's memory
    world(),
    Promise.all(APP.configuration.map(bytes)),
    storage?.prepare(),
  ]);
  storage?.attach(miser.FS);
  APP.configuration.forEach((name, index) => {
    const path = `/${name}`;
    miser.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    miser.FS.writeFile(path, files[index]);
  });
  miser.boot(contents);
  const value = APP.start
    ? miser.call(APP.start, APP.configuration.length > 0 ? `/${APP.configuration[0]}` : '')
    : null;
  jsBridge.connect((text) => miser.call(APP.entry, text));
  held?.forEach((value) => postMessage({ post: value }));
  held = null;
  postMessage({ ready: { value, memoryMiB: miser.HEAPU8.length / 1048576 } });
  return miser;
}

let lisp = null; // promise of the virtual machine

onmessage = async ({ data }) => {
  try {
    if (lisp === null) {
      lisp = start(data);
      await lisp;
      return;
    }
    if (data.save) { keep(data.save, save); return; }
    if (data.forget) { keep(data.forget, () => saved.forget()); return; }
    const answer = (await lisp).call(APP.entry, data.call);
    if (answer !== '') postMessage({ answer }); // '': the answer comes later
  } catch (error) {
    postMessage(error.broken ? { broken: error.message } : { failed: String(error) });
  }
};

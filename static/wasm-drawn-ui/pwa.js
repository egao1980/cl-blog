const PWA = {"updateNotice":"A new version is ready. It starts when all tabs and windows of this application have been closed.","threads":false,"saves":false};

// pwa.js -- The page's side: starts the Lisp image in its worker, and keeps the application
// for a start with no network. app-package-backend-pwa writes PWA, above these lines.
//
//   const lisp = pwa.start({ board: { url: '…' } });   // what config.get gives to Lisp
//   lisp.onpost = (value) => { … };                    // (js-call "page.post" value) in Lisp
//   const { value } = await lisp.ready;                // what the start function returned
//   const answer = await lisp.call('greet', { name }); // an operation of js-bridge-protocol
//
// What a worker has to own, such as a canvas it draws on, is moved to it. A worker script of
// the application takes it with pwaWorker.ontransfer, and pwaWorker.post goes to lisp.onpost:
//
//   pwa.start(config, { transfer: () => ({ canvas: element.transferControlToOffscreen() }) });
//
// When the application has a save function, a world it saved is kept in the browser and
// started in place of the shipped one:
//
//   pwa.start(config, { savedWorld: false });          // start the shipped one this time
//   lisp.saved                                         // { state, savedAt, bytes, problem }
//   await lisp.saveWorld(); await lisp.forgetWorld();  // the new lisp.saved, or an Error
//
// A new build that is ready shows PWA.updateNotice, when there is one, and is the event
// "pwa-update" on window. It starts when every tab and window of the application was closed.
'use strict';

globalThis.pwa = (() => {
  function notice(role, ...parts) {
    const element = document.createElement('p');
    element.className = `pwa-${role === 'alert' ? 'problem' : 'update'}`;
    element.setAttribute('role', role);
    element.append(...parts);
    document.body.prepend(element);
  }
  const problem = (...parts) => { console.error(...parts); notice('alert', parts.join(' ')); };

  async function keep() {
    if (!('serviceWorker' in navigator)) return;
    let announced = false; // an installation can be seen here and by its event
    const announce = () => {
      if (announced) return;
      announced = true;
      if (PWA.updateNotice) notice('status', PWA.updateNotice);
      dispatchEvent(new Event('pwa-update'));
    };
    try {
      const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
      if (registration.waiting) return announce();
      const watch = (installing) => {
        const first = !registration.active;
        installing?.addEventListener('statechange', () => {
          if (installing.state === 'installed' && !first) announce();
        });
      };
      watch(registration.installing);
      registration.addEventListener('updatefound', () => watch(registration.installing));
    } catch (error) {
      console.warn('Nothing is kept for a start without the server:', error);
    }
  }

  function start(config = {}, { savedWorld = true, transfer = null } = {}) {
    const calls = new Map(); // id -> { resolve, reject, message }, those without an answer
    let nextId = 1;
    let begun;
    let failure = null; // after it nothing answers
    const lisp = {
      onpost: null,
      onlog: null,
      saved: null, // until the worker has looked, and when there is no save function
      ready: new Promise((resolve, reject) => { begun = { resolve, reject }; }),
      call: (op, args = null) => ask((id) => ({ call: JSON.stringify({ kind: 'call', id, op, args }) })),
      saveWorld() {
        navigator.storage?.persist?.().catch(() => {}); // or the browser may delete it when it needs room
        return ask((id) => ({ save: id }));
      },
      forgetWorld: () => ask((id) => ({ forget: id })),
    };
    function ask(make) {
      if (failure) return Promise.reject(failure);
      const id = nextId++;
      const message = make(id);
      return new Promise((resolve, reject) => {
        calls.set(id, { resolve, reject, message });
        if (started) worker.postMessage(message);
      });
    }
    const taken = (id) => {
      const call = calls.get(id);
      calls.delete(id);
      return call;
    };
    lisp.ready.catch(() => {}); // the page says what went wrong, also to those who do not wait
    const fail = (text) => {
      const error = new Error(text);
      problem(text);
      failure = error;
      begun.reject(error);
      for (const { reject } of calls.values()) reject(error);
      calls.clear();
    };
    let worker = null;
    let started = false; // it has the message that has to be its first
    if (!globalThis.isSecureContext || location.protocol === 'file:') {
      fail('This application has to come over HTTPS, or from localhost: a browser keeps and starts it from nowhere else.');
      return lisp;
    }
    if (PWA.threads && !globalThis.crossOriginIsolated) {
      fail('This application uses threads, and its host does not send the headers they need: Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.');
      return lisp;
    }
    const receive = ({ data, target }) => {
      if (target !== worker) return; // the last words of one that was ended
      if (data.ready) {
        begun.resolve(data.ready);
        keep(); // not before: its downloads would compete with the start
      } else if ('post' in data) {
        lisp.onpost?.(data.post);
      } else if ('answer' in data) {
        const { id, ok, value, error } = JSON.parse(data.answer);
        const call = taken(id);
        if (ok) call?.resolve(value);
        else call?.reject(Object.assign(new Error(error.message), { name: error.name }));
      } else if (data.refused) {
        taken(data.done)?.reject(new Error(data.refused));
      } else if (data.saved) {
        lisp.saved = data.saved;
        taken(data.done)?.resolve(data.saved);
      } else if (data.broken) {
        // Nothing of the saved world is left behind, and nobody is locked out by it.
        console.warn('The saved world did not start:', data.broken);
        worker.terminate();
        begin(data.broken);
      } else if (data.log) {
        lisp.onlog?.(data.log);
      } else if (data.failed) {
        fail(`The Lisp image failed: ${data.failed}`);
      }
    };
    // One page has the saved world. Its lock goes with it at once, while the files of a worker
    // that was ended in a computation stay locked for some seconds.
    const alone = new Promise((resolve) => {
      if (!PWA.saves || !navigator.locks) { resolve(true); return; }
      navigator.locks.request(`saved-world ${new URL('.', location.href).pathname}`, { signal: AbortSignal.timeout(500) },
        () => { resolve(true); return new Promise(() => {}); }).catch(() => resolve(false));
    });
    const begin = async (skip) => {
      started = false;
      let moved = null; // asked for again for each worker: what was moved is gone
      try { moved = transfer?.() ?? null; } catch (error) { fail(`The page could not hand over what Lisp needs: ${error.message}`); return; }
      worker = new Worker('worker.js');
      worker.onmessage = receive;
      worker.onerror = (event) => fail(`The worker did not load: ${event.message || 'worker.js or a file it loads is missing'}`);
      worker.postMessage({ start: config, moved, skip, alone: await alone }, Object.values(moved ?? {}));
      started = true;
      for (const { message } of calls.values()) worker.postMessage(message);
    };
    begin(!savedWorld);
    return lisp;
  }

  return { start };
})();

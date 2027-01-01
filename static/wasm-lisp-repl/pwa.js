const PWA = {"updateNotice":"A new version is ready. It starts when all tabs and windows of this application have been closed.","threads":false};

// pwa.js -- The page's side: starts the Lisp image in its worker, and keeps the application
// for a start with no network. app-package-backend-pwa writes PWA, above these lines.
//
//   const lisp = pwa.start({ board: { url: '…' } });   // what config.get gives to Lisp
//   lisp.onpost = (value) => { … };                    // (js-call "page.post" value) in Lisp
//   const { value } = await lisp.ready;                // what the start function returned
//   const answer = await lisp.call('greet', { name }); // an operation of js-bridge-protocol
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

  function start(config = {}) {
    const calls = new Map(); // id -> { resolve, reject }
    let nextId = 1;
    let begun;
    let failure = null; // after it nothing answers
    const lisp = {
      onpost: null,
      onlog: null,
      ready: new Promise((resolve, reject) => { begun = { resolve, reject }; }),
      call(op, args = null) {
        if (failure) return Promise.reject(failure);
        const id = nextId++;
        return new Promise((resolve, reject) => {
          calls.set(id, { resolve, reject });
          worker?.postMessage({ call: JSON.stringify({ kind: 'call', id, op, args }) });
        });
      },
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
    if (!globalThis.isSecureContext || location.protocol === 'file:') {
      fail('This application has to come over HTTPS, or from localhost: a browser keeps and starts it from nowhere else.');
      return lisp;
    }
    if (PWA.threads && !globalThis.crossOriginIsolated) {
      fail('This application uses threads, and its host does not send the headers they need: Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.');
      return lisp;
    }
    worker = new Worker('worker.js');
    worker.onmessage = ({ data }) => {
      if (data.ready) {
        begun.resolve(data.ready);
        keep(); // not before: its downloads would compete with the start
      } else if ('post' in data) {
        lisp.onpost?.(data.post);
      } else if ('answer' in data) {
        const { id, ok, value, error } = JSON.parse(data.answer);
        const call = calls.get(id);
        calls.delete(id);
        if (ok) call?.resolve(value);
        else call?.reject(Object.assign(new Error(error.message), { name: error.name }));
      } else if (data.log) {
        lisp.onlog?.(data.log);
      } else if (data.failed) {
        fail(`The Lisp image failed: ${data.failed}`);
      }
    };
    worker.onerror = (event) => fail(`The worker did not load: ${event.message || 'worker.js or a file it loads is missing'}`);
    worker.postMessage({ start: config });
    return lisp;
  }

  return { start };
})();

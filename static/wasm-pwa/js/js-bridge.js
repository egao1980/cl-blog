// js-bridge.js -- The JavaScript half of js-bridge-backend-miser: one host function,
// "js-bridge", that calls every function registered here by name.
//
//   importScripts('miser-worker.js', 'js/js-bridge.js', 'js/web-worker.js');
//   jsBridge.register('page.title', () => title);
//   const miser = await createMiser({ hostFunctions: jsBridge.hostFunctions });
//   miser.boot(world);
//   jsBridge.connect((text) => miser.call('my-app:entry', text));
//
// A registered function gets the decoded arguments and returns the value, or throws.
// When Lisp asked for later results (js-call-async) it also gets the call:
//
//   call.emit(value, { more })   a result; with more: true the call stays open
//   call.fail(error)             the last result, a failure
//   call.signal                  an AbortSignal, aborted when Lisp cancels the call
//
// A promise it returns is the last result. { async: true } marks a function whose
// results only come later: a synchronous js-call of it fails, and a plain return value
// is not a result. Lisp gets later results as messages, never while Lisp is running.
//
// A classic script, for a web worker or Node.js. It sets globalThis.jsBridge. The
// envelopes are those of js-bridge-protocol.
'use strict';

(() => {
  const isPromise = (value) => typeof value?.then === 'function';

  const failure = (error) => ({
    ok: false,
    error: error instanceof Error
      ? { name: error.name, message: error.message }
      : { name: 'Error', message: String(error) },
  });

  class JsBridge {
    #functions = new Map(); // name -> { fn, async }
    #open = new Map();      // id -> AbortController: the calls with results to come
    #queue = [];            // { id, text }: the results Lisp has not had yet
    #scheduled = false;
    #deliver = null;

    // What createMiser takes as hostFunctions.
    hostFunctions = { 'js-bridge': (text) => this.#answer(text) };

    register(name, fn, { async = false } = {}) {
      if (typeof name !== 'string' || name === '' || name.startsWith('bridge.')) {
        throw new TypeError(`not a name for a function: ${name}`);
      }
      if (typeof fn !== 'function') {
        throw new TypeError(`${name}: not a function`);
      }
      this.#functions.set(name, { fn, async });
      return name;
    }

    // Start giving Lisp its later results: DELIVER takes the text of a message.
    connect(deliver) {
      this.#deliver = deliver;
      this.#schedule(queueMicrotask);
    }

    // The ids of the calls whose last result is still to come.
    openCalls() {
      return [...this.#open.keys()];
    }

    #answer(text) {
      let id;
      try {
        const request = JSON.parse(text);
        if (request === null || typeof request !== 'object' || Array.isArray(request)) {
          throw new Error('The request is not a JSON object.');
        }
        id = request.id;
        return JSON.stringify({ ok: true, value: this.#call(request.fn, request.args ?? null, id) });
      } catch (error) {
        this.#drop(id);
        return JSON.stringify(failure(error));
      }
    }

    #call(name, args, id) {
      if (name === 'bridge.functions') {
        return [...this.#functions.keys()];
      }
      if (name === 'bridge.cancel') {
        this.#drop(args.id);
        return null;
      }
      const entry = this.#functions.get(name);
      if (!entry) {
        throw Object.assign(new Error(`no function ${name}`), { name: 'FunctionMissing' });
      }
      if (id !== undefined) {
        this.#start(entry, args, id);
        return undefined;
      }
      const answersLater = () => new Error(`${name} answers later: it needs an id`);
      if (entry.async) {
        throw answersLater();
      }
      const value = entry.fn(args);
      if (isPromise(value)) {
        value.then(undefined, () => {}); // nobody waits for it
        throw answersLater();
      }
      return value;
    }

    #start({ fn, async }, args, id) {
      const controller = new AbortController();
      this.#open.set(id, controller);
      const send = (result, more) => {
        if (this.#open.get(id) !== controller) return; // canceled, or had its last result
        const text = JSON.stringify({ kind: 'result', id, ...result }); // may throw
        if (!more) this.#open.delete(id);
        this.#queue.push({ id, text });
        this.#schedule(queueMicrotask);
      };
      const call = {
        id,
        signal: controller.signal,
        emit: (value, { more = false } = {}) => send({ ok: true, value, more }, more),
        fail: (error) => send(failure(error), false),
      };
      const value = fn(args, call);
      if (isPromise(value)) {
        value.then((last) => call.emit(last)).then(undefined, (error) => call.fail(error));
      } else if (!async) {
        call.emit(value);
      }
    }

    // Forget the call ID, and the results of it that Lisp has not had.
    #drop(id) {
      const controller = this.#open.get(id);
      this.#open.delete(id);
      this.#queue = this.#queue.filter((result) => result.id !== id);
      controller?.abort();
    }

    #schedule(run) {
      if (this.#scheduled || !this.#deliver || this.#queue.length === 0) return;
      this.#scheduled = true;
      run(() => {
        this.#scheduled = false;
        this.#flush();
      });
    }

    // Deliver what is queued now. What Lisp starts meanwhile waits for a later task, so
    // an endless chain of results leaves the page's messages their turn.
    #flush() {
      for (let left = this.#queue.length; left > 0 && this.#queue.length > 0; left--) {
        const { text } = this.#queue.shift();
        try {
          this.#deliver(text);
        } catch (error) {
          console.error('js-bridge: a result was not delivered:', error);
          if (error.ended) { // the Lisp program is gone
            this.#deliver = null;
            this.#queue = [];
            for (const controller of this.#open.values()) controller.abort();
            this.#open.clear();
            return;
          }
        }
      }
      this.#schedule((next) => setTimeout(next, 0));
    }
  }

  globalThis.jsBridge = new JsBridge();
})();

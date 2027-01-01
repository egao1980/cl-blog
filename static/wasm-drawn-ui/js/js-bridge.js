// js-bridge.js -- The JavaScript half of js-bridge-backend-miser: one host function,
// "js-bridge", that calls every function registered here by name.
//
//   importScripts('miser-worker.js', 'js/js-bridge.js', 'js/web-worker.js');
//   jsBridge.register('page.title', () => title);
//   const miser = await createMiser(jsBridge.vmOptions({ print: console.log }));
//   miser.boot(world);
//   jsBridge.connect((text) => miser.call('my-app:entry', text));
//
// A registered function gets the decoded arguments and the call, and returns the value, or
// throws. The call has
//
//   call.octets                  an array of Uint8Array: the octet vectors Lisp sent along
//
// and when Lisp asked for later results (js-call-async) also
//
//   call.emit(value, { more, octets })   a result; with more: true the call stays open
//   call.fail(error)                     the last result, a failure
//   call.signal                          an AbortSignal, aborted when Lisp cancels the call
//
// jsBridge.withOctets(value, [bytes, ...]) as the returned value sends octets along with it.
//
// Octets are copied between Lisp's vectors and arrays of JavaScript, straight from and to
// the VM's memory, which the bridge has from vmOptions, or from attach(miser) when the VM
// was made without it. call.octets belong to the function. What it sends must stay as it is
// until Lisp has it. Without a VM octets travel as base64, and the bridge warns once.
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

  class WithOctets {
    constructor(value, octets) { Object.assign(this, { value, octets }); }
  }

  // BYTES, an ArrayBuffer or a view of one, as a Uint8Array of the same memory.
  const asOctets = (bytes) => {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    throw new TypeError('octets are an array of Uint8Array');
  };

  const toBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  };
  const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

  class JsBridge {
    #functions = new Map(); // name -> { fn, async }
    #open = new Map();      // id -> AbortController: the calls with results to come
    #queue = [];            // { id, text, parcel, octets }: the results Lisp has not had yet
    #scheduled = false;
    #deliver = null;
    #vm = null;             // whose HEAPU8 is the memory. It is another one after each growth
    #warned = false;        // that octets go as base64
    #parcels = new Map();   // parcel -> [Uint8Array]: the octets Lisp was told of, to take
    #lastParcel = 0;

    // What createMiser takes as hostFunctions. Lisp names its vectors by address and length,
    // and keeps them alive until the function returns.
    hostFunctions = {
      'js-bridge': (text) => this.#answer(text),
      // "ADDRESS LENGTH ...", a newline and the request
      'js-bridge-octets': (text) => {
        const end = text.indexOf('\n');
        const octets = this.#places(text.slice(0, end)).map(([at, length]) => this.#vm.HEAPU8.slice(at, at + length));
        return this.#answer(text.slice(end + 1), octets);
      },
      // "PARCEL ADDRESS LENGTH ...": fill the vectors. "PARCEL": only forget it
      'js-bridge-take': (text) => {
        const [parcel, ...places] = text.split(' ');
        this.#take(Number(parcel), this.#places(places.join(' ')));
        return '';
      },
    };

    // OPTIONS for createMiser, with the host functions of the bridge. createMiser makes the
    // object it is given the VM, so the bridge has the VM's memory from here on.
    vmOptions(options = {}) {
      this.#vm = { ...options, hostFunctions: { ...options.hostFunctions, ...this.hostFunctions } };
      return this.#vm;
    }

    // Let octets go straight from and to the memory of MISER, a VM that was made without
    // vmOptions. Return MISER.
    attach(miser) {
      if (!(miser?.HEAPU8 instanceof Uint8Array)) {
        throw new TypeError('not a VM that shows its memory as HEAPU8');
      }
      this.#vm = miser;
      return miser;
    }

    // VALUE, with an array of Uint8Array beside it, for a function to return.
    withOctets(value, octets) {
      return new WithOctets(value, octets);
    }

    // How many octets wait here for Lisp.
    keptOctets() {
      return [...this.#parcels.values(), ...this.#queue.map((result) => result.octets)].flat()
        .reduce((sum, bytes) => sum + bytes.length, 0);
    }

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

    // Can octets go straight from and to the VM's memory?
    get #direct() {
      return this.#vm?.HEAPU8 instanceof Uint8Array;
    }

    // OCTETS, an array of Uint8Array or of base64, go as base64: say so, the first time.
    #warnOfBase64(octets) {
      if (this.#warned || !octets.some((each) => each.length > 0)) return;
      this.#warned = true;
      console.warn('js-bridge: octets cross as base64, which is slow; make the VM with createMiser(jsBridge.vmOptions({ ... })) or call jsBridge.attach(miser)');
    }

    #places(text) {
      const numbers = text === '' ? [] : text.split(' ').map(Number);
      return Array.from({ length: numbers.length / 2 }, (_, i) => [numbers[2 * i], numbers[2 * i + 1]]);
    }

    #take(parcel, places) {
      const octets = this.#parcels.get(parcel);
      this.#parcels.delete(parcel);
      if (places.length === 0) return;
      if (octets?.length !== places.length || octets.some((bytes, i) => bytes.length !== places[i][1])) {
        throw new Error(`no octets of these lengths in the parcel ${parcel}`);
      }
      octets.forEach((bytes, i) => this.#vm.HEAPU8.set(bytes, places[i][0]));
    }

    // The text of ENVELOPE, an answer or a message, that brings OCTETS; and the parcel Lisp
    // takes them from.
    #pack(envelope, given = []) {
      if (!Array.isArray(given)) throw new TypeError('octets are an array of Uint8Array');
      const octets = given.map(asOctets);
      if (octets.length === 0) return { text: JSON.stringify(envelope), octets };
      if (!this.#direct) {
        this.#warnOfBase64(octets);
        return { text: JSON.stringify({ ...envelope, octets: octets.map(toBase64) }), octets: [] };
      }
      const parcel = ++this.#lastParcel;
      const text = JSON.stringify({ ...envelope, octets: { parcel, lengths: octets.map((bytes) => bytes.length) } });
      return { text, parcel, octets };
    }

    #answer(text, octets) {
      let id;
      try {
        const request = JSON.parse(text);
        if (request === null || typeof request !== 'object' || Array.isArray(request)) {
          throw new Error('The request is not a JSON object.');
        }
        id = request.id;
        if (request.octets) this.#warnOfBase64(request.octets);
        const result = this.#call(request.fn, request.args ?? null, id,
          octets ?? (request.octets ?? []).map(fromBase64));
        const [value, given] = result instanceof WithOctets ? [result.value, result.octets] : [result];
        const answer = this.#pack({ ok: true, value }, given);
        if (answer.parcel) this.#parcels.set(answer.parcel, answer.octets); // Lisp takes it at once
        return answer.text;
      } catch (error) {
        this.#drop(id);
        return JSON.stringify(failure(error));
      }
    }

    #call(name, args, id, octets) {
      if (name === 'bridge.functions') {
        return [...this.#functions.keys()];
      }
      if (name === 'bridge.octets') { // does Lisp give and take addresses?
        return this.#direct;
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
        this.#start(entry, args, id, octets);
        return undefined;
      }
      const answersLater = () => new Error(`${name} answers later: it needs an id`);
      if (entry.async) {
        throw answersLater();
      }
      const value = entry.fn(args, { octets });
      if (isPromise(value)) {
        value.then(undefined, () => {}); // nobody waits for it
        throw answersLater();
      }
      return value;
    }

    #start({ fn, async }, args, id, octets) {
      const controller = new AbortController();
      this.#open.set(id, controller);
      const send = (result, more, given) => {
        if (this.#open.get(id) !== controller) return; // canceled, or had its last result
        const message = this.#pack({ kind: 'result', id, ...result }, given); // may throw
        if (!more) this.#open.delete(id);
        this.#queue.push({ id, ...message });
        this.#schedule(queueMicrotask);
      };
      const call = {
        id,
        octets,
        signal: controller.signal,
        emit: (value, { more = false, octets: given } = {}) => (value instanceof WithOctets
          ? send({ ok: true, value: value.value, more }, more, value.octets)
          : send({ ok: true, value, more }, more, given)),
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
        const { text, parcel, octets } = this.#queue.shift();
        if (parcel) this.#parcels.set(parcel, octets);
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
        } finally {
          this.#parcels.delete(parcel); // when nobody waited for the result
        }
      }
      this.#schedule((next) => setTimeout(next, 0));
    }
  }

  globalThis.jsBridge = new JsBridge();
})();

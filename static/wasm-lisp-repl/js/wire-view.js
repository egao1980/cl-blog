// wire-view.js -- the view end of ui-wire in JavaScript, with no DOM in it.
//
// A port of src/view.lisp and src/view-tree.lisp: the same rules, the same state.
// Values stay as the wire writes them (a keyword is {"$kw": "name"}); nothing is
// turned into another type. dom-view.js draws the tree this file keeps.
//
// A channel is an object with
//   send(text)   one message out; throws when the channel is closed
//   receive()    the next message in: a string, null when none waits, WireView.EOF
//   close()      idempotent
//   isOpen()
// WireView.portChannel(post) makes one for a message port: POST sends a text, and
// the port's message event calls channel.deliver(text).
//
// Works as a script in a page (window.WireView) and as a module under Node.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WireView = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EOF = Symbol('eof');

  // What a view does with an inbound message in a state: the view rows of the
  // admission table (tests/conformance/protocol.json).
  const TO_RUN = ['hello', 'events', 'ack', 'resync', 'facts', 'bye'];
  const HANDLED = ['frame', 'results', 'link', 'layout', 'restoration', 'ping', 'pong', 'error'];
  const REQUIRED = {
    welcome: ['version', 'run', 'view', 'class', 'commit'],
    refused: ['reason'],
    frame: ['kind', 'commit', 'ops', 'seen'],
    results: ['results'],
    link: ['link'],
    layout: ['commit', 'rectangles'],
    restoration: ['entries'],
    error: ['reason'],
    hello: ['versions'], events: ['events'], facts: ['facts'],
  };

  class WireError extends Error {
    constructor(reason, text) {
      super(reason + (text ? ': ' + text : ''));
      this.reason = reason;
    }
  }

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const isInteger = (x) => Number.isInteger(x);

  // ---- Wire values (tests/conformance/values.json) ----

  const TAGS = {
    $kw: (v) => typeof v === 'string',
    $sym: (v) => typeof v === 'string' && v.includes(':'),
    $int: (v) => typeof v === 'string' && /^-?[0-9]+$/.test(v),
    $ratio: (v) => Array.isArray(v) && v.length === 2 && v.every(integerValue) && !isZero(v[1]),
    $char: (v) => typeof v === 'string' && [...v].length === 1,
    $cons: (v) => Array.isArray(v) && v.length === 2 && v.every(validValue),
    $vec: (v) => Array.isArray(v) && v.every(validValue),
  };
  function integerValue(v) {
    return isInteger(v) || (v !== null && typeof v === 'object' && !Array.isArray(v) &&
      Object.keys(v).length === 1 && '$int' in v && TAGS.$int(v.$int));
  }
  function isZero(v) { return v === 0 || (typeof v === 'object' && /^-?0+$/.test(v.$int)); }

  // True when V is a wire value. KNOWN: a function of a package name, for $sym.
  function validValue(v, known) {
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (Array.isArray(v)) return v.every((item) => validValue(item, known));
    if (typeof v !== 'object') return false;
    const keys = Object.keys(v);
    if (keys.length !== 1 || !(keys[0] in TAGS) || !TAGS[keys[0]](v[keys[0]])) return false;
    if (keys[0] === '$sym' && typeof known === 'function') return known(v.$sym);
    return true;
  }

  // ---- The tree ----

  class Node {
    constructor(handle, cls, key, props) {
      this.handle = handle;
      this.class = cls;
      this.key = key;
      this.props = new Map(props);   // in the order of the create
      this.held = new Map();         // prop -> {value, seen}: values of the run not shown yet
      this.rectangle = null;
      this.parent = null;
      this.children = [];
    }
  }

  class Tree {
    constructor() {
      this.root = new Node(0, null, null, []);
      this.nodes = new Map([[0, this.root]]);
    }
    node(handle) {
      const node = this.nodes.get(handle);
      if (!node) throw new WireError('malformed', 'no node ' + handle);
      return node;
    }
    at(path) {
      let node = this.root;
      for (const key of path) {
        node = node.children.find((child) => same(child.key, key));
        if (!node) return null;
      }
      return node === this.root ? null : node;
    }
  }

  function unlink(node) {
    const parent = node.parent;
    node.parent = null;
    if (parent) parent.children = parent.children.filter((child) => child !== node);
  }
  function destroy(tree, node) {
    unlink(node);
    for (const child of [...node.children]) destroy(tree, child);
    tree.nodes.delete(node.handle);
  }
  function release(node, prop, show) {
    const held = node.held.get(prop);
    if (held) {
      if (show) node.props.set(prop, held.value);
      node.held.delete(prop);
    }
  }

  // Apply OPS in order. WAITS: a function of a handle and a prop: the seen of the
  // frame when a value for the prop has to wait, else null.
  function applyOps(tree, ops, keys, waits) {
    const keyOf = new Map((keys || []).map(([handle, key]) => [handle, key]));
    for (const [kind, ...args] of ops) {
      if (kind === 'create') {
        const [handle, cls, props] = args;
        const pairs = [];
        for (let i = 0; i < props.length; i += 2) pairs.push([props[i], props[i + 1]]);
        tree.nodes.set(handle, new Node(handle, cls, keyOf.has(handle) ? keyOf.get(handle) : null, pairs));
      } else if (kind === 'set') {
        const [handle, prop, value] = args;
        const node = tree.node(handle);
        const seen = waits ? waits(handle, prop) : null;
        if (seen !== null && seen !== undefined) node.held.set(prop, { value, seen });
        else { release(node, prop, false); node.props.set(prop, value); }
      } else if (kind === 'insert') {
        const parent = tree.node(args[0]);
        const child = tree.node(args[1]);
        unlink(child);
        parent.children.splice(Math.min(args[2], parent.children.length), 0, child);
        child.parent = parent;
      } else if (kind === 'remove') {
        unlink(tree.node(args[1]));
      } else if (kind === 'destroy') {
        destroy(tree, tree.node(args[0]));
      }
    }
    return tree;
  }

  const OP_SHAPES = {
    create: (a, known) => a.length === 3 && isInteger(a[0]) && typeof a[1] === 'string' && known(a[1]) &&
      Array.isArray(a[2]) && a[2].length % 2 === 0 && a[2].every((x, i) => (i % 2 ? validValue(x) : typeof x === 'string')),
    set: (a) => a.length === 3 && isInteger(a[0]) && typeof a[1] === 'string' && validValue(a[2]),
    insert: (a) => a.length === 3 && a.every(isInteger),
    remove: (a) => a.length === 2 && a.every(isInteger),
    destroy: (a) => a.length === 1 && isInteger(a[0]),
  };

  // [handle, [left, top, width, height]]: integers below 2^53, no negative size.
  function validRectangle(row) {
    return Array.isArray(row) && row.length === 2 && Number.isSafeInteger(row[0]) && row[0] >= 0 &&
      Array.isArray(row[1]) && row[1].length === 4 && row[1].every(Number.isSafeInteger) &&
      row[1][2] >= 0 && row[1][3] >= 0;
  }

  // An asset's URL: http or https with a host; no user, query, fragment or step up its path.
  function assetUrl(text) {
    if (typeof text !== 'string' || /[?#]/.test(text) || text.split('/').includes('..')) return false;
    let url;
    try { url = new URL(text); } catch (error) { return false; }
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '' &&
      url.username === '' && url.password === '';
  }

  // ---- The view ----

  class WireView {
    // Options: id, class ('full'), root, principal, token, pairing (a code), minor,
    // versions ([1]), capabilities, reports: rows [event, prop] for the nodes of any
    // class or [class, event, prop] for those of one, the first that fits counts;
    // packages: the packages whose classes it takes (['ui-protocol', 'ui-layout']);
    // maxMessageSize (1048576, null for none).
    constructor(options = {}) {
      this.id = options.id ?? null;
      this.class = options.class ?? 'full';
      this.root = options.root ?? null;
      this.principal = options.principal ?? null;
      this.token = options.token ?? null;
      this.code = options.pairing ?? null;
      this.minor = options.minor ?? (this.code ? 1 : 0);
      this.versions = options.versions ?? [1];
      this.capabilities = options.capabilities ?? null;
      this.reports = options.reports ?? [];
      this.packages = options.packages ?? ['ui-protocol', 'ui-layout'];
      this.maxMessageSize = options.maxMessageSize === undefined ? 1048576 : options.maxMessageSize;
      this.askedToPair = false;
      this.credentialLife = null;
      this.detachReason = null;
      this.assets = [];
      this.ancestors = new Map();
      this.channel = null;
      this.link = 'away';
      this.commit = null;
      this.runId = null;
      this.version = null;
      this.tree = new Tree();
      this.rules = [];
      this.events = [];              // those without a result, oldest first
      this.history = new Map();      // every event by its id
      this.results = [];             // oldest first
      this.settled = 0;              // every event up to this id has a result
      this.facts = [];               // [name, value, serial]
      this.notes = [];               // [key path, state, serial]
      this.reported = 0;
      this.replayed = 0;
      this.told = false;
      this.restoration = [];
      this.refusal = null;
      this.synced = false;
      this.moved = false;
      this.asked = false;
      this.news = false;
      this.onchange = null;          // called after a pump or a user action that changed something
    }

    // ---- What the view shows ----

    // The tree as [{class, key, props: [name, value, ...], children}], the shape the
    // conformance suite reads.
    snapshot(node = this.tree.root) {
      return node.children.map((child) => ({
        class: { $sym: child.class },
        key: child.key,
        props: [...child.props].flat(),
        children: this.snapshot(child),
      }));
    }
    outbox() { return this.events.filter((event) => event.status === 'waiting').map((event) => event.id); }
    nodeAt(path) { return this.tree.at(path); }
    pathOf(node) {
      const path = [];
      for (let n = node; n && n.parent; n = n.parent) path.unshift(n.key);
      return path;
    }
    toldMinor(minor) { return !!this.version && this.version[0] === 1 && this.version[1] >= minor; }

    // ---- Sending ----

    say(message) {
      const channel = this.channel;
      if (!channel) return false;
      try {
        channel.send(JSON.stringify(message));
        return true;
      } catch (error) {
        channel.close();
        return false;
      }
    }
    goAway() {
      const channel = this.channel;
      this.channel = null;
      if (channel) channel.close();
      if (this.link !== 'detached') this.link = 'away';
      this.synced = false;
      this.asked = false;
    }
    live() {
      if (this.channel && !this.channel.isOpen()) this.goAway();
      return this.link === 'connected' && this.synced;
    }
    sayNow(message) {
      if (!this.live()) return false;
      if (this.say(message)) return true;
      this.goAway();
      return false;
    }
    checkAttached() {
      if (this.link === 'detached') throw new WireError('detached', 'the view is detached');
    }
    sayHello() {
      const code = this.code;
      this.link = 'connecting';
      this.detachReason = null;
      this.askedToPair = !!code;
      if (code) this.token = null;
      const hello = { type: 'hello', versions: this.versions, class: this.class };
      const put = (name, value) => { if (value !== null && value !== undefined) hello[name] = value; };
      put('root', this.root);
      put('principal', this.principal);
      put('capabilities', this.capabilities);
      put('minor', this.minor > 0 ? this.minor : null);
      if (code) put('pairing', code);
      else { put('view', this.id); put('commit', this.commit); put('run', this.runId); put('token', this.token); }
      if (!this.say(hello)) this.goAway();
    }
    forgetCode() { this.code = null; this.askedToPair = false; }

    // Say hello on CHANNEL with the id, the commit and the run id the view has.
    connect(channel) {
      this.checkAttached();
      this.goAway();
      if (this.askedToPair) this.forgetCode();
      this.channel = channel;
      this.told = false;
      this.sayHello();
      return this;
    }

    // ---- The user ----

    offlineRule(handle, event) {
      const row = this.rules.find((rule) => rule.handle === handle && rule.event === event);
      return (row && row.offline) || 'queue';
    }
    reportedProp(cls, event) {
      for (const row of this.reports) {
        if (row.length === 3 ? row[0] === cls && row[1] === event : row[0] === event) return row[row.length - 1];
      }
      return null;
    }
    eventMessage(event) {
      const message = { id: event.id };
      if (event.commit !== null) message.commit = event.commit;
      message.handle = event.handle;
      message.event = event.name;
      if (event.payload && event.payload.length) message.payload = event.payload;
      if (event.queued) message.queued = true;
      if (event.source !== null && this.toldMinor(2)) message.source = event.source;
      return message;
    }
    keepEvent(node, event, status) {
      event.status = status;
      this.history.set(event.id, event);
      this.events.push(event);
      if (event.prop) node.props.set(event.prop, event.payload[0]);
      return { id: event.id, status: status === 'waiting' ? 'queued' : status };
    }
    nodeThere(path) {
      const node = this.tree.at(path);
      if (!node) throw new WireError('missing', 'no node at ' + JSON.stringify(path));
      return node;
    }

    // The user makes EVENT with PAYLOAD (an array) on the node at PATH. Returns
    // {id, status: 'sent' | 'queued'} or {status: 'dropped' | 'blocked'}.
    fire(path, event, payload = [], sourcePath = null) {
      this.checkAttached();
      const node = this.nodeThere(path);
      const source = sourcePath ? this.nodeThere(sourcePath) : null;
      const made = {
        id: this.history.size + 1, commit: this.commit, handle: node.handle, name: event,
        payload: payload || [], prop: payload && payload.length ? this.reportedProp(node.class, event) : null,
        path, class: node.class, queued: false, status: null,
        source: source ? source.handle : null, sourcePath, sourceClass: source ? source.class : null,
      };
      let outcome;
      if (this.sayNow({ type: 'events', events: [this.eventMessage(made)] })) {
        outcome = this.keepEvent(node, made, 'sent');
      } else {
        const rule = this.offlineRule(node.handle, event);
        outcome = rule === 'queue' ? this.keepEvent(node, made, 'waiting')
          : { status: rule === 'drop' ? 'dropped' : 'blocked' };
      }
      this.changed();
      return outcome;
    }
    // The user drops the node at SOURCEPATH on the one at PATH.
    drop(sourcePath, path, payload, position = 'on', key = null) {
      return this.fire(path, 'drop', [payload, { $kw: position }, key], sourcePath);
    }
    resend(id) {
      this.checkAttached();
      const event = this.history.get(id);
      if (!event) throw new WireError('missing', 'no event ' + id);
      const sent = event.status !== 'waiting' && this.sayNow({ type: 'events', events: [this.eventMessage(event)] });
      return { id, status: sent ? 'sent' : 'queued' };
    }
    keepLast(key, datum, entries) {
      const entry = [key, datum, ++this.reported];
      const old = entries.findIndex((e) => same(e[0], key));
      if (old >= 0) entries[old] = entry; else entries.push(entry);
      if (entries.length > 1024) entries.splice(entries.reduce((m, e, i) => (e[2] < entries[m][2] ? i : m), 0), 1);
      return entries;
    }
    // Note STATE, a flat array of names and values, for the node at PATH.
    note(path, state) {
      this.checkAttached();
      this.notes = this.keepLast(path, state, this.notes);
      this.sayNow({ type: 'restoration', entries: [[path, state]] });
      return this;
    }
    // Report the view fact NAME, a wire value; null retracts it.
    setFact(name, value) {
      this.checkAttached();
      this.facts = this.keepLast(name, value, this.facts);
      this.sayNow({ type: 'facts', facts: [[name, value]] });
      return this;
    }
    // Close the view on purpose: bye when it has a channel; link detached.
    close() {
      if (this.link !== 'detached') {
        this.say({ type: 'bye' });
        this.link = 'detached';
      }
      this.goAway();
      this.changed();
      return this;
    }

    // ---- Results ----

    unanswered(handle, prop, seen) {
      return this.events.some((event) => event.handle === handle && event.prop === prop && event.id > seen);
    }
    takeResult(result) {
      const event = this.events.find((e) => e.id === result.id);
      if (!event) return;
      event.status = 'answered';
      this.events = this.events.filter((e) => e !== event);
      this.news = true;
      this.results.push(result);
      for (let next = this.history.get(this.settled + 1); next && next.status === 'answered';
        next = this.history.get(this.settled + 1)) this.settled++;
      const node = this.tree.nodes.get(event.handle);
      const prop = event.prop;
      if (node && prop) {
        if (result.status !== 'refused') {
          const held = node.held.get(prop);
          if (held && held.seen < event.id) release(node, prop, false);
        } else if (!this.unanswered(event.handle, prop, 0)) {
          release(node, prop, true);
        }
      }
    }
    takeGone(event) { this.takeResult({ id: event.id, status: 'refused', reason: 'gone' }); }

    // ---- Frames ----

    eventsOfStatus(...statuses) { return this.events.filter((event) => statuses.includes(event.status)); }
    addressAgain() {
      for (const event of this.eventsOfStatus('sent')) this.takeGone(event);
      const successor = (path, cls) => {
        const node = this.tree.at(path);
        return node && node.class === cls ? node : null;
      };
      for (const event of this.eventsOfStatus('waiting')) {
        const node = successor(event.path, event.class);
        const source = event.source !== null ? successor(event.sourcePath, event.sourceClass) : null;
        if (node && (source || event.source === null)) {
          event.handle = node.handle;
          event.commit = null;
          if (source) event.source = source.handle;
        } else {
          this.takeGone(event);
        }
      }
      this.moved = false;
    }
    showInput(seen) {
      for (const event of this.eventsOfStatus('sent', 'waiting')) {
        const node = this.tree.nodes.get(event.handle);
        if (node && event.prop && node.props.has(event.prop) && event.id > seen) {
          if (!node.held.has(event.prop)) node.held.set(event.prop, { value: node.props.get(event.prop), seen });
          node.props.set(event.prop, event.payload[0]);
        }
      }
    }
    takeFrame(frame) {
      if (frame.kind === 'tree') {
        this.tree = applyOps(new Tree(), frame.ops, frame.keys, null);
        if (this.moved) this.addressAgain();
        this.showInput(frame.seen);
      } else if (frame.kind === 'ops') {
        applyOps(this.tree, frame.ops, frame.keys,
          (handle, prop) => (this.unanswered(handle, prop, frame.seen) ? frame.seen : null));
      } else {
        this.tree = new Tree();
        this.link = 'detached';
      }
    }
    replay() {
      this.synced = true;
      this.replayed = this.reported;
      if (this.facts.length) this.say({ type: 'facts', facts: this.facts.map(([name, value]) => [name, value]) });
      if (this.notes.length) this.say({ type: 'restoration', entries: this.notes.map(([path, state]) => [path, state]) });
      const events = this.eventsOfStatus('sent');
      for (const event of this.eventsOfStatus('waiting')) {
        event.status = 'sent';
        event.queued = true;
        events.push(event);
      }
      if (events.length) this.say({ type: 'events', events: events.map((event) => this.eventMessage(event)) });
    }
    askAgain(commit) {
      if (!this.asked) {
        this.asked = true;
        this.say(commit === null ? { type: 'resync' } : { type: 'resync', commit });
      }
    }
    applyFrame(frame) {
      this.takeFrame(frame);
      for (const [cls, ancestors] of frame.classes || []) this.ancestors.set(cls, ancestors);
      if ('rules' in frame || frame.kind !== 'ops') this.rules = frame.rules || [];
      this.commit = frame.commit;
      this.asked = false;
      this.news = true;
      if (!this.synced && frame.kind !== 'end') this.replay();
    }
    fits(frame) { return frame.kind !== 'ops' || (this.commit !== null && frame.from === this.commit); }

    // ---- Messages ----

    notice(reason, message) {
      const type = message && typeof message.type === 'string' ? message.type : null;
      return { type: 'error', reason, of: type, text: reason };
    }
    knownClass(name) {
      const colon = name.indexOf(':');
      return colon > 0 && this.packages.includes(name.slice(0, colon));
    }
    // TEXT decoded, and what it is to the admission table: a type, 'unknown' or 'malformed'.
    read(text) {
      if (this.maxMessageSize !== null && text.length > this.maxMessageSize) return [null, 'malformed'];
      let message;
      try { message = JSON.parse(text); } catch (error) { return [null, 'malformed']; }
      if (message === null || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
        return [null, 'malformed'];
      }
      const type = message.type;
      if (!(type in REQUIRED) && !TO_RUN.includes(type) && !HANDLED.includes(type)) return [message, 'unknown'];
      for (const key of REQUIRED[type] || []) {
        if (message[key] === undefined || message[key] === null) return [null, 'malformed'];
      }
      if (type === 'frame' && !this.validFrame(message)) return [null, 'malformed'];
      if (type === 'results' && !(Array.isArray(message.results) && message.results.every((r) => r && isInteger(r.id)))) {
        return [null, 'malformed'];
      }
      if (type === 'layout' && !(isInteger(message.commit) && Array.isArray(message.rectangles) && message.rectangles.every(validRectangle))) {
        return [null, 'malformed'];
      }
      return [message, type];
    }
    validFrame(frame) {
      const known = (name) => this.knownClass(name);
      return ['tree', 'ops', 'end'].includes(frame.kind) && isInteger(frame.commit) && isInteger(frame.seen) &&
        Array.isArray(frame.ops) &&
        frame.ops.every((op) => Array.isArray(op) && op[0] in OP_SHAPES && OP_SHAPES[op[0]](op.slice(1), known)) &&
        (frame.keys === undefined || frame.keys === null ||
          (Array.isArray(frame.keys) && frame.keys.every((k) => Array.isArray(k) && k.length === 2 && isInteger(k[0]))));
    }
    handleText(text) {
      const [message, what] = this.read(text);
      const state = this.link;
      if (state === 'connecting') {
        if (what === 'welcome') this.onWelcome(message);
        else if (what === 'refused') this.onRefused(message);
        return;                                           // everything else is dropped
      }
      if (state !== 'connected') return;
      if (what === 'malformed') this.say(this.notice('malformed', message));
      else if (what === 'welcome' || what === 'refused') this.say(this.notice('malformed', message));
      else if (what === 'unknown' || TO_RUN.includes(what)) this.say(this.notice('unknown-message', message));
      else this['on' + what[0].toUpperCase() + what.slice(1)](message);
    }
    onFrame(frame) {
      if (this.fits(frame)) {
        try {
          this.applyFrame(frame);
        } catch (error) {
          if (!(error instanceof WireError)) throw error;
          // Ops on a node that is not there: the tree is not the run's any more.
          this.say(this.notice('malformed', frame));
          this.askAgain(null);
        }
      } else if (this.commit !== null && frame.commit <= this.commit) {
        // A duplicate: dropped without a word.
      } else {
        this.askAgain(this.commit);
      }
    }
    onWelcome(message) {
      if (this.askedToPair) {
        if (message.credential) {
          this.token = message.credential;
          this.credentialLife = message.expires ?? null;
        }
        this.forgetCode();
      }
      if (this.runId !== null && message.run !== this.runId) {
        this.moved = true;
        this.commit = null;
      }
      this.id = message.view;
      this.runId = message.run;
      this.version = message.version;
      this.assets = this.toldMinor(2) ? (message.assets || []).filter((asset) => assetUrl(asset[1])) : [];
      this.link = 'connected';
    }
    onRefused(message) {
      if (message.reason !== 'version') this.forgetCode();
      this.link = 'detached';
      this.refusal = message;
    }
    onResults(message) { for (const result of message.results) this.takeResult(result); }
    onLink(message) {
      this.link = 'detached';
      this.detachReason = message.reason ?? null;
    }
    onRestoration(message) {
      const record = message.entries;
      this.restoration = record;
      if (this.told) {
        this.notes = this.notes.map((note) => {
          const told = record.find((entry) => same(entry[0], note[0]));
          return told && note[2] <= this.replayed ? [note[0], told[1], note[2]] : note;
        });
      } else {
        this.told = true;
      }
    }
    onLayout(message) {
      if (!this.toldMinor(3)) {
        this.say(this.notice('unknown-message', message));
      } else if (message.commit <= (this.commit ?? -1)) {
        for (const [handle, rectangle] of message.rectangles) {
          const node = this.tree.nodes.get(handle);
          if (node) node.rectangle = rectangle;
        }
      }
    }
    onPing(message) { this.say('n' in message ? { type: 'pong', n: message.n } : { type: 'pong' }); }
    onPong() {}
    onError() {}

    // ---- Pumping ----

    // Handle every message that is there; returns how many. A frame applied or a
    // result taken is acknowledged once, at the end.
    pump() {
      let count = 0;
      while (this.channel) {
        const text = this.channel.receive();
        if (text === null || text === undefined) break;
        if (text === EOF) { this.goAway(); continue; }
        this.handleText(text);
        count++;
      }
      if (this.news) {
        this.news = false;
        if (this.link === 'connected' &&
            !this.say({ type: 'ack', commit: this.commit, results: this.settled })) this.goAway();
      }
      this.changed();
      return count;
    }
    changed() { if (this.onchange) this.onchange(this); }
  }

  // A channel on a message port. POST: a function of one text. The port's message
  // event calls deliver(text); closed() says that the port is gone.
  function portChannel(post, onClose) {
    const inbox = [];
    let open = true;
    return {
      send(text) { if (!open) throw new WireError('closed', 'the channel is closed'); post(text); },
      receive() { return inbox.length ? inbox.shift() : (open ? null : EOF); },
      close() { if (open) { open = false; if (onClose) onClose(); } },
      isOpen() { return open; },
      deliver(text) { if (open) inbox.push(text); },
    };
  }

  WireView.EOF = EOF;
  WireView.WireError = WireError;
  WireView.portChannel = portChannel;
  WireView.validValue = validValue;
  return WireView;
});

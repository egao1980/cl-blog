// web-worker-storage.js -- Files that outlive the worker: a directory of Emscripten's
// in-memory file system, kept in the origin private file system (OPFS) or, where a
// browser has no OPFS, in IndexedDB. Load it after js-bridge.js.
//
//   const [miser] = await Promise.all([createMiser(...), webWorkerStorage.prepare()]);
//   webWorkerStorage.attach(miser.FS);
//   miser.boot(world);                  // then Lisp mounts: (mount-storage)
//
// Everything a browser only does asynchronously (the lock, opening the files) happens in
// prepare, before Lisp runs. So on OPFS a flush is finished when the call returns.
//
// A flush writes only the files that changed, as one unit: after a crash the directory is
// as some earlier flush left it, never half of one. What Lisp did not flush is flushed
// when its call has returned.
//
// On OPFS the store is a log in two files, of which one is in use. A batch is a 16-byte
// frame (magic, length of the head, length of the bodies, CRC-32), a head in JSON and the
// contents of the changed files. When most of the log is outdated, the next flush writes
// the whole directory into the other file and empties this one.
//
// A classic script, for a web worker or Node.js. It sets globalThis.webWorkerStorage.
'use strict';

(() => {
  const MAGIC = 0x31535757; // "WWS1"
  const FRAME = 16;
  const SLACK = 1 << 20;    // a log may be this much longer than twice the files in it
  const CHANGES = Symbol('changes'); // on a file's node: how often it was written

  const failure = (name, message) => Object.assign(new Error(message), { name });
  const unavailable = (message) => failure('StorageUnavailable', message);
  const inUse = () => failure('StorageInUse', 'another tab or worker has the storage open');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
  });
  function crc32(bytes) {
    let crc = -1;
    for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return ~crc >>> 0;
  }

  // An entry is { path, type: 'file' | 'dir' | 'link', mode, mtime, link, size, bytes() }.
  // PATH is below the mount and starts with a slash.

  function encodeBatch(generation, full, entries, gone) {
    const head = new TextEncoder().encode(JSON.stringify({
      generation, full, gone,
      entries: entries.map(({ path, type, mode, mtime, link, size }) => ({ path, type, mode, mtime, link, size })),
    }));
    const size = entries.reduce((sum, entry) => sum + entry.size, 0);
    const batch = new Uint8Array(FRAME + head.length + size);
    batch.set(head, FRAME);
    let at = FRAME + head.length;
    for (const entry of entries) {
      if (entry.size > 0) batch.set(entry.bytes(), at);
      at += entry.size;
    }
    [MAGIC, head.length, size, crc32(batch.subarray(FRAME))]
      .forEach((word, i) => new DataView(batch.buffer).setUint32(4 * i, word, true));
    return batch;
  }

  // The files that the whole batches in LOG leave, and where the last of these ends.
  function decodeLog(log) {
    const view = new DataView(log.buffer, log.byteOffset, log.length);
    const files = new Map();
    let generation = 0;
    let end = 0;
    while (end + FRAME <= log.length) {
      const [magic, headLength, size, crc] = [0, 4, 8, 12].map((at) => view.getUint32(end + at, true));
      const next = end + FRAME + headLength + size;
      if (magic !== MAGIC || next > log.length || crc !== crc32(log.subarray(end + FRAME, next))) break;
      let at = end + FRAME + headLength;
      const head = JSON.parse(new TextDecoder().decode(log.subarray(end + FRAME, at)));
      if (end === 0 ? !head.full : head.generation !== generation) break;
      generation = head.generation;
      for (const path of head.gone) files.delete(path);
      for (const entry of head.entries) {
        const bytes = log.subarray(at, at + entry.size);
        files.set(entry.path, { ...entry, bytes: () => bytes });
        at += entry.size;
      }
      end = next;
    }
    return { files, generation, end };
  }

  class OpfsStore {
    kind = 'opfs';
    async = false;
    #slots;          // two access handles
    #active = 0;     // the slot in use
    #generation = 0; // of the log in it
    #end = 0;        // its length

    static available() {
      return Boolean(globalThis.navigator?.storage?.getDirectory) &&
        (!globalThis.FileSystemFileHandle || 'createSyncAccessHandle' in FileSystemFileHandle.prototype);
    }

    static async open(name, wait) {
      let directory = await navigator.storage.getDirectory();
      for (const part of ['web-worker-storage', name]) {
        directory = await directory.getDirectoryHandle(part, { create: true });
      }
      const store = new OpfsStore();
      store.#slots = [];
      try {
        for (const slot of ['a', 'b']) {
          store.#slots.push(await OpfsStore.#access(await directory.getFileHandle(slot, { create: true }), wait));
        }
      } catch (error) {
        store.close();
        throw error;
      }
      return store;
    }

    // The worker of a page just left may still hold the file for some milliseconds.
    static async #access(file, wait) {
      for (const end = performance.now() + wait; ; await sleep(10)) {
        try {
          return await file.createSyncAccessHandle();
        } catch (error) {
          if (error.name !== 'NoModificationAllowedError') throw error;
          if (performance.now() > end) throw inUse();
        }
      }
    }

    load() {
      const logs = this.#slots.map((slot) => {
        const bytes = new Uint8Array(slot.getSize());
        slot.read(bytes, { at: 0 });
        return decodeLog(bytes);
      });
      this.#active = logs[1].generation > logs[0].generation ? 1 : 0;
      const { files, generation, end } = logs[this.#active];
      this.#generation = generation;
      this.#end = end;
      // What a crash left: the start of a batch, or the log that a new one replaced.
      if (this.#slots[this.#active].getSize() > end) this.#slots[this.#active].truncate(end);
      if (this.#slots[1 - this.#active].getSize() > 0) this.#slots[1 - this.#active].truncate(0);
      return files;
    }

    // ALL has an entry for every file, CHANGED those to write; GONE are paths.
    commit(changed, gone, all) {
      if (this.#end === 0) {
        this.#end = this.#write(this.#active, 0, encodeBatch(++this.#generation, true, all, []));
        return;
      }
      const sum = (entries) => entries.reduce((total, entry) => total + entry.size, 0);
      if (this.#end + sum(changed) > 2 * sum(all) + SLACK) {
        try {
          const end = this.#write(1 - this.#active, 0, encodeBatch(this.#generation + 1, true, all, []));
          this.#slots[this.#active].truncate(0);
          this.#active = 1 - this.#active;
          this.#generation++;
          this.#end = end;
          return;
        } catch (error) {
          if (error.name !== 'QuotaExceededError') throw error; // no room for a second copy
        }
      }
      this.#end = this.#write(this.#active, this.#end, encodeBatch(this.#generation, false, changed, gone));
    }

    // Returns where the batch ends, once it is on the disk.
    #write(index, at, batch) {
      const slot = this.#slots[index];
      try {
        const written = slot.write(batch, { at });
        if (written !== batch.length) {
          throw failure('QuotaExceededError', `only ${written} of ${batch.length} bytes were written`);
        }
        slot.flush();
        return at + batch.length;
      } catch (error) {
        try { slot.truncate(at); } catch { /* the checksum tells the rest from a batch */ }
        throw error;
      }
    }

    clear() {
      for (const slot of [this.#slots[this.#active], this.#slots[1 - this.#active]]) {
        slot.truncate(0);
        slot.flush();
      }
      this.#end = 0;
    }

    close() {
      for (const slot of this.#slots) slot.close();
    }
  }

  const settled = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  class IndexedDbStore {
    kind = 'idbfs';
    async = true;
    #database;

    static async open(name) {
      const request = indexedDB.open(`web-worker-storage ${name}`, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      const store = new IndexedDbStore();
      store.#database = await settled(request);
      return store;
    }

    async load() {
      const files = this.#database.transaction('files').objectStore('files');
      const [paths, entries] = await Promise.all([settled(files.getAllKeys()), settled(files.getAll())]);
      return new Map(paths.map((path, i) => {
        const { bytes, ...entry } = entries[i];
        return [path, { ...entry, path, bytes: () => bytes }];
      }));
    }

    commit(changed, gone) {
      return this.#transaction((files) => {
        for (const path of gone) files.delete(path);
        for (const { path, type, mode, mtime, link, size, bytes } of changed) {
          files.put({ type, mode, mtime, link, size, bytes: size > 0 ? bytes() : new Uint8Array(0) }, path);
        }
      });
    }

    clear() {
      return this.#transaction((files) => files.clear());
    }

    #transaction(work) {
      return new Promise((resolve, reject) => {
        const transaction = this.#database.transaction('files', 'readwrite', { durability: 'strict' });
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        work(transaction.objectStore('files'));
      });
    }
  }

  class WebWorkerStorage {
    #preparing = null;
    #store = null;
    #error = null;      // why there is no store
    #loaded = null;     // path -> entry, until the mount
    #fs = null;
    #mount = null;      // the mounted directory, without a slash at its end
    #stored = new Map(); // path -> { node, changes }: what the last flush saw
    #touched = false;   // something may have changed since
    #scheduled = false;
    #quiet = false;     // while the store fills the directory
    #tail = Promise.resolve(); // the last flush of a store that answers later
    #failure = null;    // of the last flush

    // Lock and open the store, and read it. Never fails: a failure is Lisp's to handle,
    // when it mounts. Resolves to { kind, error }.
    //   kind  'opfs' (IndexedDB where a browser has no OPFS), 'idbfs' or 'memory';
    //         default: storage.kind of the page's configuration, else 'opfs'
    //   name  which store of this origin; default: the directory of the worker's URL
    //   wait  milliseconds to wait for a tab or worker that has it open
    prepare({ kind = globalThis.webWorkerHost?.config?.storage?.kind ?? 'opfs',
              name = globalThis.location ? new URL('.', location.href).pathname : '/', wait = 1000 } = {}) {
      this.#preparing ??= this.#open(kind, encodeURIComponent(name), wait)
        .catch((error) => { this.#error = error; })
        .then(() => ({ kind: this.#store?.kind ?? 'memory', error: this.#error }));
      return this.#preparing;
    }

    async #open(kind, name, wait) {
      if (kind === 'memory') return;
      if (kind !== 'opfs' && kind !== 'idbfs') throw unavailable(`no kind of storage: ${kind}`);
      await this.#lock(name, wait);
      let store = null;
      if (kind === 'opfs' && OpfsStore.available()) {
        try {
          store = await OpfsStore.open(name, wait);
        } catch (error) {
          // Some browsers refuse OPFS in a private window. After any other failure the
          // files may be there: IndexedDB would hide them behind an empty directory.
          if (error.name !== 'SecurityError') throw error;
        }
      }
      if (store === null) {
        if (!globalThis.indexedDB) throw unavailable('neither OPFS nor IndexedDB is here');
        store = await IndexedDbStore.open(name);
      }
      this.#loaded = await store.load();
      this.#store = store;
    }

    // One worker at a time has the store. The browser frees the lock when it ends.
    #lock(name, wait) {
      if (!globalThis.navigator?.locks) return Promise.resolve();
      return new Promise((resolve, reject) => {
        navigator.locks.request(`web-worker-storage ${name}`, { signal: AbortSignal.timeout(wait) }, () => {
          resolve();
          return new Promise(() => {}); // held as long as the worker runs
        }).catch((error) => reject(error.name === 'TimeoutError' || error.name === 'AbortError' ? inUse() : error));
      });
    }

    // The file system of the VM: miser.FS.
    attach(fs) {
      this.#fs = fs;
    }

    mount({ mount, kind }) {
      if (kind === 'memory') return { kind, files: 0, bytes: 0 };
      if (this.#mount !== null) throw unavailable(`storage is mounted at ${this.#mount}`);
      if (this.#error) {
        throw this.#error.name.startsWith('Storage') ? this.#error : unavailable(String(this.#error));
      }
      if (!this.#store || !this.#fs) {
        throw unavailable("the worker's script has to await webWorkerStorage.prepare() and call attach(miser.FS) first");
      }
      if (kind !== this.#store.kind && kind !== 'opfs') {
        throw unavailable(`the store that was prepared is ${this.#store.kind}, not ${kind}: ` +
                          "storage.kind has to be in the page's configuration");
      }
      if (!/^(\/[^/]+)+$/.test(mount)) throw unavailable(`no directory to mount at: ${mount}`);
      const FS = this.#fs;
      const memory = FS.filesystems.MEMFS;
      FS.mkdirTree(mount);
      FS.mount({ mount: (options) => this.#track(memory.mount(options)) }, {}, mount);
      this.#mount = mount;
      this.#fill(this.#loaded);
      this.#loaded = null;
      this.#stored = this.#tree();
      return this.#totals();
    }

    #fill(files) {
      const FS = this.#fs;
      this.#quiet = true;
      try {
        const entries = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1)); // parents first
        for (const { path, type, link, bytes } of entries) {
          const full = this.#mount + path;
          if (type === 'dir') FS.mkdir(full);
          else if (type === 'link') FS.symlink(link, full);
          else FS.writeFile(full, bytes());
        }
        for (const { path, type, mode, mtime } of entries.reverse()) {
          if (type === 'link') continue;
          FS.chmod(this.#mount + path, mode);
          FS.utime(this.#mount + path, mtime, mtime);
        }
      } finally {
        this.#quiet = false;
      }
    }

    // Have the operations of a node of the in-memory file system say what they change, as
    // Emscripten's IDBFS does for its autoPersist.
    #track(node) {
      const { node_ops: nodeOps, stream_ops: streamOps } = node;
      const written = (target) => {
        target[CHANGES] = (target[CHANGES] ?? 0) + 1;
        this.#touch();
      };
      node.node_ops = { ...nodeOps, setattr: (target, ...rest) => { nodeOps.setattr(target, ...rest); written(target); } };
      if (this.#fs.isDir(node.mode)) {
        for (const operation of ['mknod', 'symlink']) {
          node.node_ops[operation] = (...args) => { this.#touch(); return this.#track(nodeOps[operation](...args)); };
        }
        for (const operation of ['rename', 'unlink', 'rmdir']) {
          node.node_ops[operation] = (...args) => { nodeOps[operation](...args); this.#touch(); };
        }
      } else {
        node.stream_ops = { ...streamOps };
        for (const operation of ['write', 'msync']) {
          if (!streamOps[operation]) continue;
          node.stream_ops[operation] = (stream, ...rest) => {
            const result = streamOps[operation](stream, ...rest);
            written(stream.node);
            return result;
          };
        }
      }
      return node;
    }

    #touch() {
      if (this.#quiet) return;
      this.#touched = true;
      if (this.#scheduled) return;
      this.#scheduled = true;
      queueMicrotask(async () => { // Lisp has returned
        this.#scheduled = false;
        try {
          await this.flush();
        } catch (error) {
          console.error('web-worker-storage: the files are not stored:', error);
        }
      });
    }

    // path -> { node, changes } of everything below the mount.
    #tree() {
      const FS = this.#fs;
      const all = new Map();
      const visit = (directory) => {
        for (const name of FS.readdir(this.#mount + directory)) {
          if (name === '.' || name === '..') continue;
          const path = `${directory}/${name}`;
          const { node } = FS.lookupPath(this.#mount + path, { follow: false });
          all.set(path, { node, changes: node[CHANGES] ?? 0 });
          if (FS.isDir(node.mode)) visit(path);
        }
      };
      visit('');
      return all;
    }

    #entry(path) {
      const FS = this.#fs;
      const full = this.#mount + path;
      const { mode, mtime, size } = FS.lstat(full);
      const type = FS.isDir(mode) ? 'dir' : FS.isLink(mode) ? 'link' : 'file';
      return {
        path, type, mode: mode & 0o7777, mtime: mtime.getTime(),
        link: type === 'link' ? FS.readlink(full) : undefined,
        size: type === 'file' ? size : 0,
        bytes: () => FS.readFile(full),
      };
    }

    #difference() {
      const now = this.#tree();
      const changed = [...now.keys()].filter((path) => {
        const [before, after] = [this.#stored.get(path), now.get(path)];
        return !before || before.node !== after.node || before.changes !== after.changes;
      });
      return { now, changed, gone: [...this.#stored.keys()].filter((path) => !now.has(path)) };
    }

    // Store what changed. Returns how many files and directories that were; on IndexedDB
    // a promise of it.
    flush() {
      return this.#inTurn(() => {
        if (!this.#touched) return 0;
        const { now, changed, gone } = this.#difference();
        this.#touched = false;
        const count = changed.length + gone.length;
        if (count === 0) return 0;
        const entries = (paths) => paths.map((path) => this.#entry(path));
        const finish = () => { this.#stored = now; return count; };
        const done = this.#store.commit(entries(changed), gone, this.#store.async ? null : entries([...now.keys()]));
        return done ? done.then(finish) : finish();
      });
    }

    // Delete everything below the mount, and what the store has of it. Returns as flush does.
    clear() {
      this.#mounted();
      const FS = this.#fs;
      const all = [...this.#tree()];
      this.#quiet = true;
      try {
        for (const [path, { node }] of all.reverse()) { // children first
          if (FS.isDir(node.mode)) FS.rmdir(this.#mount + path); else FS.unlink(this.#mount + path);
        }
      } finally {
        this.#quiet = false;
      }
      return this.#inTurn(() => {
        const finish = () => { this.#stored = new Map(); return all.length; };
        const done = this.#store.clear();
        return done ? done.then(finish) : finish();
      });
    }

    status() {
      this.#mounted();
      const { changed, gone } = this.#difference();
      return { ...this.#totals(), mount: this.#mount, unsaved: changed.length + gone.length, failure: this.#failure };
    }

    #totals() {
      const files = [...this.#tree().keys()].map((path) => this.#entry(path)).filter(({ type }) => type === 'file');
      return { kind: this.#store.kind, files: files.length, bytes: files.reduce((sum, { size }) => sum + size, 0) };
    }

    #mounted() {
      if (this.#mount === null) throw unavailable('no storage is mounted');
    }

    // Do WORK on the store: at once on OPFS, after the work before it on IndexedDB. A
    // failure is kept for status, and the next flush tries again.
    #inTurn(work) {
      this.#mounted();
      const succeed = (value) => { this.#failure = null; return value; };
      const fail = (error) => {
        this.#touched = true;
        this.#failure = `${error.name}: ${error.message}`;
        throw error;
      };
      if (this.#store.async) {
        const run = this.#tail.then(work).then(succeed, fail);
        this.#tail = run.catch(() => {});
        return run;
      }
      let value;
      try { value = work(); } catch (error) { fail(error); }
      return succeed(value);
    }
  }

  const storage = globalThis.webWorkerStorage = new WebWorkerStorage();
  jsBridge.register('storage.mount', (args) => storage.mount(args));
  jsBridge.register('storage.flush', () => storage.flush());
  jsBridge.register('storage.clear', () => storage.clear());
  jsBridge.register('storage.status', () => storage.status());
})();

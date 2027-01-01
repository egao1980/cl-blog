const APP = {"scripts":["miser-worker.js","js/modules.js"],"world":"app.mir.gz","configuration":[],"start":"web-worker-repl:start","entry":"web-worker-repl:entry","threads":null};

// worker.js -- The Lisp side of the page: a web worker with Miser's virtual machine and the
// application's world. app-package-backend-pwa writes APP, above these lines.
//
// From the page:   { start: config } first, then { call: text }, the text of a message for Lisp.
// To the page:     { ready: { value, memoryMiB } } once, VALUE from the application's start
//                  function; { answer: text }; { post: value } for what Lisp says with the
//                  JavaScript function "page.post"; { log: record }; { failed: reason }.
'use strict';

importScripts(...APP.scripts);

jsBridge.register('page.post', (value) => { postMessage({ post: value }); return null; });

async function bytes(name) {
  const response = await fetch(name);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const contents = new Uint8Array(await response.arrayBuffer());
  // A packed file is unpacked here, unless the host sent it with Content-Encoding: gzip
  // and the browser has done so.
  if (!name.endsWith('.gz') || contents[0] !== 0x1f || contents[1] !== 0x8b) return contents;
  const unpacked = new Blob([contents]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(unpacked).arrayBuffer());
}

async function start(config) {
  const storage = globalThis.webWorkerStorage; // of web-worker-storage, when the world has it
  webWorkerHost.config = config ?? {};
  const [miser, world, files] = await Promise.all([
    createMiser({
      ...(APP.threads ? { threads: APP.threads } : {}),
      print: (line) => console.log(line),
      printErr: (line) => console.error(line),
      hostFunctions: jsBridge.hostFunctions,
    }).then((vm) => jsBridge.attach(vm)), // octets go straight to and from the VM's memory
    bytes(APP.world),
    Promise.all(APP.configuration.map(bytes)),
    storage?.prepare(),
  ]);
  storage?.attach(miser.FS);
  APP.configuration.forEach((name, index) => {
    const path = `/${name}`;
    miser.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    miser.FS.writeFile(path, files[index]);
  });
  miser.boot(world);
  const value = APP.start
    ? miser.call(APP.start, APP.configuration.length > 0 ? `/${APP.configuration[0]}` : '')
    : null;
  jsBridge.connect((text) => miser.call(APP.entry, text));
  postMessage({ ready: { value, memoryMiB: miser.HEAPU8.length / 1048576 } });
  return miser;
}

let lisp = null; // promise of the virtual machine

onmessage = async ({ data }) => {
  try {
    if (lisp === null) {
      lisp = start(data.start);
      await lisp;
      return;
    }
    const answer = (await lisp).call(APP.entry, data.call);
    if (answer !== '') postMessage({ answer }); // '': the answer comes later
  } catch (error) {
    postMessage({ failed: String(error) });
  }
};

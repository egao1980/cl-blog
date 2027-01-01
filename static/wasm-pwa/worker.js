// The Lisp side of the page: a web worker with Miser's VM and the application's world.
//
// The page's first message is the application's configuration. Every other is the text of a
// message for Lisp. What comes back: { wire } for a frame of the user interface, { answer }
// for each message, { ready } once, { failed } when the image did not start or broke.
importScripts('miser-worker.js', 'js/modules.js'); // modules.js loads the files of (js-modules)

jsBridge.register('page.wire', (text) => { postMessage({ wire: text }); return null; });

const WORLD = 'app.mir.gz'; // static-host.js makes it 'app.mir.gz'

// The contents of a file of the application; one that is packed as .gz is unpacked here.
async function bytes(name) {
  const response = await fetch(name);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const contents = name.endsWith('.gz') ? new Response(response.body.pipeThrough(new DecompressionStream('gzip'))) : response;
  return new Uint8Array(await contents.arrayBuffer());
}

async function start(config) {
  webWorkerHost.config = config;
  const [miser, world, settings] = await Promise.all([
    createMiser({
      print: (line) => console.log(line),
      printErr: (line) => console.error(line),
      hostFunctions: jsBridge.hostFunctions,
    }).then((vm) => jsBridge.attach(vm)), // bodies go straight to and from the VM's memory
    bytes(WORLD),
    bytes('app.toml'),
    webWorkerStorage.prepare(),
  ]);
  webWorkerStorage.attach(miser.FS);
  miser.FS.writeFile('/app.toml', settings);
  miser.boot(world);
  // Mounts the storage. Returns how octets cross the bridge: native, or base64 without attach.
  const octets = miser.call('web-worker-board:start', '/app.toml');
  jsBridge.connect((text) => miser.call('web-worker-board:entry', text));
  postMessage({ ready: { octets, memoryMiB: miser.HEAPU8 ? miser.HEAPU8.length / 1048576 : null } });
  return miser;
}

let lisp = null; // promise of the VM

onmessage = async ({ data }) => {
  try {
    if (lisp === null) {
      lisp = start(data);
      await lisp;
      return;
    }
    const miser = await lisp;
    postMessage({ answer: miser.call('web-worker-board:entry', data) });
  } catch (error) {
    postMessage({ failed: String(error) });
  }
};

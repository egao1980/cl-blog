// The Lisp side of a page: a web worker that holds the Miser VM (WebAssembly) and
// one loaded world. Each message is one call of the world's SERVE, a string in and a string out:
//   {id, world, request}  in
//   {id, response, ms, memoryMiB, boot}  out
// The world is fetched and loaded on the first message and kept. Its name comes
// in that message, not in the worker's URL: a script answered by a service worker
// has the URL of the cached response, without the query. A world whose name ends
// in .gz is unpacked here (a static host serves it as it is).
importScripts('miser-worker.js');

const SERVE = { 'repl.mir.gz': 'wasm-hello:serve', 'todo.mir.gz': 'wasm-todo:serve' };

let lisp = null; // promise of the booted module
const timings = {};

async function fetchWorld(name) {
  const response = await fetch(name);
  if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
  timings.worldTransferBytes = Number(response.headers.get('Content-Length')) || null;
  const stream = name.endsWith('.gz') ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body;
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function boot(worldName) {
  const t0 = performance.now();
  const world = fetchWorld(worldName);
  world.catch(() => {}); // reported by the await below
  return createMiser({
    print: (line) => postMessage({ log: line }),
    printErr: (line) => postMessage({ log: line }),
  }).then(async (M) => {
    timings.runtimeMs = performance.now() - t0;
    const bytes = await world;
    timings.fetchMs = performance.now() - t0;
    M.boot(bytes);
    timings.bootMs = performance.now() - t0;
    timings.worldBytes = bytes.length;
    return M;
  });
}

onmessage = async (event) => {
  const { id, request, world } = event.data;
  try {
    const first = lisp === null;
    if (first) lisp = boot(world);
    const M = await lisp;
    const t0 = performance.now();
    const response = M.call(SERVE[world], request);
    postMessage({
      id,
      response,
      ms: performance.now() - t0,
      memoryMiB: M.HEAPU8.length / 1048576,
      boot: first ? timings : undefined,
    });
  } catch (error) {
    postMessage({ id, error: String(error) });
  }
};

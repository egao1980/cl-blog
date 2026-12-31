---
title: "Common Lisp in a web worker: two pages with no server"
date: 2026-12-31 18:30
tags: [lisp, cl-stack, wasm]
---

Two pages to end the year with. Each one runs a Common Lisp image inside your browser: the image is compiled to WebAssembly, lives in a web worker, and there is no server behind the page. Both are installable (PWA) and start offline after the first visit.

- [A one-line REPL](wasm-repl/): type a form, get its values.
- [A to-do list written against ui-protocol](wasm-todo/): the program runs in the worker, the page only draws what it is told.

**Updated 2026-12-31:** there is a third page now, [a departures board](wasm-pwa/) that fetches a document, keeps it in your browser and starts offline with it. [What was added](posts/lisp-in-a-web-worker.html#update-a-page-that-fetches-and-remembers) is below.

<!--more-->

## How it works

The Lisp is [Miser](https://github.com/coalton-lang/miser), a Common Lisp with a small VM in C. Emscripten compiles the VM to WebAssembly: 255 kB of wasm and 98 kB of JavaScript glue, 124 kB together once compressed. The Lisp side is a saved world, a file the VM loads at start.

The page starts a web worker. The worker loads the VM and the world, and then waits. Every message from the page is one call into the image: the request goes in as text, the answer comes back as text. The image stays loaded between calls, so what you `defun` in the REPL is still there on the next line.

A service worker keeps all the files in a cache named after the build. After the first visit the page starts without the network, and the browser offers to install it.

## Page one: the REPL

[Open the REPL](wasm-repl/). One form per line. The world keeps the evaluator, so `defun`, `defmacro`, `defclass` and `defmethod` work at the prompt, next to bignums, ratios, `format` and hash tables. An error answers with its condition and the worker goes on: try `(car 1)`.

It is one line on purpose. There is no debugger and no restarts, and a form that never ends blocks the worker until you reload.

## Page two: a ui-protocol program

[Open the to-do list](wasm-todo/). This one is the reason for the exercise. [ui-protocol](https://github.com/egao1980/ui-protocol) is the UI layer of cl-stack: a program is a model, an update function and a view function, and a backend draws the tree the view returns. [ui-wire](https://github.com/egao1980/ui-wire) carries that tree to a view that is not in the same image, as JSON messages, and carries events back.

Here both ends are in your browser tab:

- In the worker: the to-do program on a headless run, behind the run end of ui-wire. It is ordinary Lisp, about 140 lines, with nothing about browsers in it.
- In the page: a view end of the wire written in JavaScript, and a small drawer that turns the tree into DOM. It computes nothing about the list. When you tick a box it sends an event with an id; the run applies it, commits, and sends back the changes to the tree.

The page shows the wire below the list, so you can watch the messages: `hello`, `welcome`, the first tree, then `events`, `results` and frames of ops.

Two things had to be added to ui-wire for this, both in 0.16.0. A run in a worker has no thread of its own, so there is now a channel fed by the host, one message at a time (`make-post-channel`), and the run is stepped once per message. And the JavaScript view end, which passes all 49 scripts of ui-wire's conformance suite for a view. The DOM drawer knows a part of the vocabulary: window, stack, text, heading, button, link, the inputs, checkbox, progress and a few more. Tables, trees, menus, tabs and dialogs are not drawn yet.

## Numbers

Measured on my machine in headless Edge, against a local static server that compresses the way a real one would. The scripts and the full output are in the demo.

| | REPL | To-do |
|---|---|---|
| Download on the first visit | 1.17 MB | 2.28 MB |
| First answer after page start, nothing cached | 120 ms | 484 ms |
| The same from the service worker's cache | 89 ms | 389 ms |
| The same with the server stopped | 84 ms | 410 ms |
| WebAssembly memory | 66 MiB | 73 MiB |
| One call | 0.3 ms for `(+ 1 2)` | 20 ms for an event |

Most of the download is the world: 1.04 MB for the REPL and 2.14 MB for the to-do list, gzipped. The to-do world has ui-protocol, ui-wire and what they depend on, saved at the strongest stripping level Miser has. Unstripped it would be 7.8 MB.

For scale, from the study that came before these pages: a hello-world image is 0.79 MB with brotli and answers in 135 ms cold, and an unstripped world with ten cl-stack libraries, ASDF and the compiler is 4.7 MB and answers in 473 ms.

## What does not work

- **No threads.** Miser on WebAssembly has none. The run is stepped when a message arrives, so nothing happens on a timer.
- **No sockets, no programs.** The image cannot open a connection or start a process.
- **Interpreter only.** WebAssembly gives no way to JIT, so heavy computation is slow: summing a list of 100,000 numbers takes about 40 ms.
- **Files in memory only.** Nothing is stored. A reload starts a fresh image, and the to-do list forgets what you added.

So this is not a way to run a server-side Lisp application in a tab. It is enough for a tool that answers from its own image: a REPL, a calculator, a form with rules behind it, a document that computes.

## Update: a page that fetches and remembers

[Open the departures board](wasm-pwa/). The two pages above talk to nobody and forget everything. This one does a bit more of what an application does: it fetches a document over HTTP, stores it in a file, shows the stored copy after a reload, and starts with the network off. The program and its user interface are again Lisp in the worker, drawn over ui-wire.

Try it in this order:

1. Open it. Nothing is stored yet, so it asks for the board and says "Fetched from the server and stored in this browser".
2. Reload. It says "This is the copy stored in this browser", and did not ask for the board.
3. Turn the network off and reload. It still starts. Press Refresh, and it shows the condition Lisp got, an `HTTP-CONNECTION-ERROR`, and keeps the board.

One thing is different from the demo in the repository. There a small server numbers its answers, so each refresh brings a new edition. This blog only serves files, so here the board is always edition 1, and the page says so. The departures are invented in both.

What is new underneath, all published:

- **A bridge.** [js-bridge-protocol](https://github.com/egao1980/js-bridge-protocol) is the boundary between the image and JavaScript: a name and a JSON text go out, a JSON text comes back, and results that take time arrive as later messages. `js-bridge-backend-miser` connects it to the VM. That part needs changes to Miser that are in [a fork](https://github.com/egao1980/miser) and not upstream. Upstream has a JavaScript FFI under review.
- **HTTP.** [http-backend-fetch](https://github.com/egao1980/http-backend-fetch) is a backend of http-protocol on the browser's `fetch`, so the program calls the same `send-async` as anywhere else. It has a cost: a body crosses the bridge as text or base64, and on this VM that takes about 1.2 to 2.8 seconds per megabyte. Fine for a small JSON document, not for a large download.
- **Files that stay.** [web-worker-storage](https://github.com/egao1980/web-worker-storage) keeps one directory of the image's file system in the browser's origin private file system (OPFS). The program uses `open` and `with-open-file` as usual. One tab at a time has the storage, held by a Web Lock. A second tab still works, but stores nothing, and says so.
- **The service worker.** It keeps the application's own files and nothing else: page, VM, world, scripts, icons. The board is not among them, so with no network Lisp gets a condition and not an old answer that looks new. A new build goes into a second cache beside the old one, and the page says a new version is ready. It starts once every tab of the old one is closed, so page, VM and world always come from the same build.

Measured in headless Edge on my machine against the demo's local server, medians of 9:

| | First answer of Lisp | The board is on the page |
|---|---|---|
| First visit | 413 ms | 447 ms, with the request |
| Reload, from the service worker's cache | 490 ms | 490 ms, from the file |
| Server stopped | 476 ms | 476 ms, from the file |

The WebAssembly memory is 33 MiB. The first visit downloads 2.8 MB from this blog, nearly all of it the world (11.4 MB unpacked). GitHub Pages compresses with gzip, and only the file types it knows, so the world is gzipped beforehand and the worker unpacks it. A server with brotli sends 2.0 MB. On a real connection the first visit takes as long as the download does. The other two rows do not depend on it.

Putting it on this blog found a mistake. GitHub Pages lets the browser keep every file for ten minutes, so without a network Refresh could have been answered from the browser's own cache, as if the server had replied. The request now says `Cache-Control: no-cache`.

Not tested: Firefox and Safari, a full storage quota on this page, and installing it. Edge reports nothing that stands against installing, but I have not done it. The limits above still hold: one thread, no sockets, interpreter only. Octets over the bridge, drawing on a canvas and threads are being worked on.

The code is in [harness/web-worker-pwa](https://github.com/egao1980/cl-stack-demos/tree/main/harness/web-worker-pwa). The longer notes are in the cl-stack docs: [the facade for such applications](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/web-worker.md), [the bridge](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/js-bridge.md), [fetch](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/http-protocol.md#in-a-web-worker-http-backend-fetch), [storage](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/web-worker-storage.md).

## Where the code is

- The demo with both pages, the build script, the measurements and two short videos: [harness/wasm-pages](https://github.com/egao1980/cl-stack-demos/tree/main/harness/wasm-pages) in cl-stack-demos.
- The channel and the JavaScript view end: [ui-wire](https://github.com/egao1980/ui-wire), in `src/post-channel.lisp` and `js/`.
- The study, with the longer list of what loads and what does not: [wasm-pwa.md](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/wasm-pwa.md).

As usual the agents did the typing. It is all alpha. Happy New Year.

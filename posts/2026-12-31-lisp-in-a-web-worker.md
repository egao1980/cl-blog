---
title: "Common Lisp in a web worker: three pages with no server"
date: 2026-12-31 18:30
tags: [lisp, cl-stack, wasm]
---

Three pages to end the year with. Each one runs a Common Lisp image inside your browser: the image is compiled to WebAssembly, lives in a web worker, and there is no server behind the page. All three start offline after the first visit.

- [A one-line REPL](wasm-repl/): type a form, get its values.
- [A to-do list written against ui-protocol](wasm-todo/): the program runs in the worker, the page only draws what it is told.
- [A departures board](wasm-pwa/): it fetches a document, keeps it in your browser, and starts offline with it.

<!--more-->

## How it works

The Lisp is [Miser](https://github.com/coalton-lang/miser), a Common Lisp with a small VM in C. Emscripten compiles the VM to WebAssembly: 255 kB of wasm and 98 kB of JavaScript glue, 124 kB together once compressed. The Lisp side is a saved world, a file the VM loads at start.

The page starts a web worker. The worker loads the VM and the world, and then waits. Every message from the page is one call into the image: the request goes in as text, the answer comes back as text. The image stays loaded between calls, so what you `defun` in the REPL is still there on the next line.

A service worker keeps the application's files in a cache named after the build. After the first visit the page starts without the network.

## Page one: the REPL

[Open the REPL](wasm-repl/). One form per line. The world keeps the evaluator, so `defun`, `defmacro`, `defclass` and `defmethod` work at the prompt, next to bignums, ratios, `format` and hash tables. An error answers with its condition and the worker goes on: try `(car 1)`.

It is one line on purpose. There is no debugger and no restarts, and a form that never ends blocks the worker until you reload.

## Page two: a ui-protocol program

[Open the to-do list](wasm-todo/). [ui-protocol](https://github.com/egao1980/ui-protocol) is the UI layer of cl-stack: a program is a model, an update function and a view function, and a backend draws the tree the view returns. [ui-wire](https://github.com/egao1980/ui-wire) carries that tree to a view that is not in the same image, as JSON messages, and carries events back.

Here both ends are in your browser tab:

- In the worker: the to-do program on a headless run, behind the run end of ui-wire. It is ordinary Lisp, about 140 lines, with nothing about browsers in it.
- In the page: a view end of the wire written in JavaScript, and a small drawer that turns the tree into DOM. It computes nothing about the list. When you tick a box it sends an event with an id; the run applies it, commits, and sends back the changes to the tree.

The page shows the wire below the list, so you can watch the messages: `hello`, `welcome`, the first tree, then `events`, `results` and frames of ops.

Two things had to be added to ui-wire for this. A run in a worker has no thread of its own, so there is a channel fed by the host, one message at a time (`make-post-channel`), and the run is stepped once per message. And the JavaScript view end, which passes all 49 scripts of ui-wire's conformance suite for a view. The DOM drawer knows a part of the vocabulary: window, stack, text, heading, button, link, the inputs, checkbox, progress and a few more. Tables, trees, menus, tabs and dialogs are not drawn yet.

## Page three: fetch, store, start offline

[Open the departures board](wasm-pwa/). The first two pages talk to nobody and forget everything. This one does what an application does. The program and its interface are again Lisp in the worker, drawn over ui-wire.

Try it in this order:

1. Open it. Nothing is stored yet, so it asks for the board and says "Fetched from the server and stored in this browser".
2. Reload. It says "This is the copy stored in this browser", and did not ask for the board.
3. Turn the network off and reload. It still starts. Press Refresh, and it shows the condition Lisp got, an `HTTP-CONNECTION-ERROR`, and keeps the board.

This blog only serves files, so the board is always edition 1, and the page says so. The demo in the repository has a small server that numbers its answers. The departures are invented in both.

What is underneath, all published:

- **A bridge.** [js-bridge-protocol](https://github.com/egao1980/js-bridge-protocol) is the boundary between the image and JavaScript: a name and a JSON text go out, a JSON text comes back, and results that take time arrive as later messages. `js-bridge-backend-miser` connects it to the VM. That part needs changes to Miser that are in [a fork](https://github.com/egao1980/miser) and not upstream. Upstream has a JavaScript FFI under review.
- **HTTP.** [http-backend-fetch](https://github.com/egao1980/http-backend-fetch) is a backend of http-protocol on the browser's `fetch`. The program calls the same `send-async` as anywhere else. What the browser decides (CORS, forbidden headers, proxies) is refused with a condition, not dropped.
- **Files that stay.** [web-worker-storage](https://github.com/egao1980/web-worker-storage) keeps one directory of the image's file system in the browser's origin private file system (OPFS). The program uses `open` and `with-open-file` as usual. One tab at a time has the storage, held by a Web Lock. A second tab still works, but stores nothing, and says so.
- **The service worker.** It keeps the application's own files and nothing else: page, VM, world, scripts, icons. The board is not among them, so with no network Lisp gets a condition and not an old answer that looks new. A new build goes into a second cache beside the old one, and the page says a new version is ready. It starts once every tab of the old one is closed.

Putting it on this blog found a mistake. GitHub Pages lets the browser keep every file for ten minutes, so without a network Refresh could have been answered from the browser's own cache, as if the server had replied. The request now says `Cache-Control: no-cache`.

## Numbers

Measured on my machine in headless Edge, against a local static server. The scripts and the full output are in the demos. The departures column is from its second build, on the same machine, which had less other work that time.

| | REPL | To-do | Departures |
|---|---|---|---|
| Download on the first visit | 1.17 MB | 2.28 MB | 2.0 MB |
| First answer after page start, nothing cached | 120 ms | 484 ms | 291 ms |
| The same from the service worker's cache | 89 ms | 389 ms | 316 ms |
| The same with the server stopped | 84 ms | 410 ms | 307 ms |
| WebAssembly memory | 66 MiB | 73 MiB | 33 MiB |
| One call | 0.3 ms for `(+ 1 2)` | 20 ms for an event | |

Most of the download is the world. The to-do and departures worlds have ui-protocol, ui-wire and what they depend on, saved at the strongest stripping level Miser has.

From this blog the departures board downloads 2.8 MB, not 2.0. GitHub Pages compresses with gzip, and only the file types it knows, so the world is gzipped beforehand and the worker unpacks it.

The third page uses half the memory of the first two. They were built first, on a shim that reserved three 16 MiB stacks. The VM's own worker build reserves 4 MiB each.

Update, 1 January 2027: I rebuilt the first two pages on the VM's own worker build. The REPL now takes 24 MiB. The to-do list starts at 30 MiB and grows to about 36 as you use it.

For scale: a hello-world image is 0.79 MB with brotli and answers in 135 ms cold. An unstripped world with ten cl-stack libraries, ASDF and the compiler is 4.7 MB and answers in 473 ms.

## What does not work

- **One thread.** These pages run a single-threaded VM. Nothing happens on its own: the image runs when a message arrives, and a timer is another message.
- **No sockets, no programs.** The image cannot open a connection or start a process. HTTP goes through the browser.
- **Interpreter only.** WebAssembly gives no way to JIT, so heavy computation is slow: summing a list of 100,000 numbers takes about 40 ms.
- **Not tested:** Firefox and Safari, a full storage quota, and installing the pages. Edge reports nothing that stands against installing, but I have not done it.

So this is not a way to run a server-side Lisp application in a tab. It is enough for a tool that answers from its own image and keeps a few files: a REPL, a calculator, a form with rules behind it, a board that works on a train.

## Since these pages were built

Three more things were published after the pages went up. The departures board now uses the first. The other two are not on these pages.

- **Bytes.** A request or response body crossed the bridge as base64, over a second per megabyte. It now goes straight through the VM's memory: about 10 ms per megabyte.
- **Threads.** The fork has a build of the VM with threads. Four threads are 3.4 times as fast as one at arithmetic. It needs a host that sends the cross-origin isolation headers, which GitHub Pages does not.
- **Canvas.** [canvas-backend-html](https://github.com/egao1980/canvas-backend-html) draws canvas-protocol charts on a browser canvas, from the worker. The whole drawn UI on it is next.

## Where the code is

- The first two pages, the build script, the measurements and two short videos: [harness/wasm-pages](https://github.com/egao1980/cl-stack-demos/tree/main/harness/wasm-pages) in cl-stack-demos.
- The departures board: [harness/web-worker-pwa](https://github.com/egao1980/cl-stack-demos/tree/main/harness/web-worker-pwa).
- The channel and the JavaScript view end: [ui-wire](https://github.com/egao1980/ui-wire), in `src/post-channel.lisp` and `js/`.
- The notes in the cl-stack docs: [the whole picture](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/wasm-pwa.md), [the facade](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/web-worker.md), [the bridge](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/js-bridge.md), [fetch](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/http-protocol.md#in-a-web-worker-http-backend-fetch), [storage](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/web-worker-storage.md), [threads](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/wasm-threads.md).

As usual the agents did the typing. It is all alpha. Happy New Year.

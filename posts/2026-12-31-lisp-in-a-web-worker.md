---
title: "Common Lisp in a web worker: two pages with no server"
date: 2026-12-31 18:30
tags: [lisp, cl-stack, wasm]
---

Two pages to end the year with. Each one runs a Common Lisp image inside your browser: the image is compiled to WebAssembly, lives in a web worker, and there is no server behind the page. Both are installable (PWA) and start offline after the first visit.

- [A one-line REPL](wasm-repl/): type a form, get its values.
- [A to-do list written against ui-protocol](wasm-todo/): the program runs in the worker, the page only draws what it is told.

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

## Where the code is

- The demo with both pages, the build script, the measurements and two short videos: [harness/wasm-pages](https://github.com/egao1980/cl-stack-demos/tree/main/harness/wasm-pages) in cl-stack-demos.
- The channel and the JavaScript view end: [ui-wire](https://github.com/egao1980/ui-wire), in `src/post-channel.lisp` and `js/`.
- The study, with the longer list of what loads and what does not: [wasm-pwa.md](https://github.com/egao1980/cl-stack/blob/main/docs/capabilities/wasm-pwa.md).

As usual the agents did the typing. It is all alpha. Happy New Year.

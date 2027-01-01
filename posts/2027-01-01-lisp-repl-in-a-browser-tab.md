---
title: A Lisp REPL in a browser tab
date: 2027-01-01 11:05
tags: [lisp, cl-stack, wasm]
---

I wanted a Lisp I can open on any machine without installing anything, my phone included. So here is one: [open the REPL](/cl-blog/wasm-lisp-repl/).

It is a whole Common Lisp image, Miser compiled to WebAssembly, running in a web worker. The compiler is in there too. You can define functions, macros and classes, and they stay for the next form. There is no server behind the page. After the first visit it starts offline, and you can install it like an app.

My favourite part is the debugger. When a form fails, it waits, and its restarts are buttons. Type a value, press `USE-VALUE`, and the form goes on from where it stopped.

Try `(loop)` as well. Lisp can't be interrupted there yet, so the page offers to throw that world away and start a new one. Your definitions are gone then. Your history is still there.

The first visit downloads about 10 MB, mostly the Lisp world. This is alpha: output shows up only when a form finishes, and there is no backtrace. An AI did most of the typing. The code is in [cl-stack-demos](https://github.com/egao1980/cl-stack-demos/tree/main/harness/web-worker-repl).

---
title: A Lisp REPL in a browser tab
date: 2027-01-01 11:05
tags: [lisp, cl-stack, wasm]
---

I wanted a Lisp I can open on any machine without installing anything, my phone included. So here is one: [open the REPL](wasm-lisp-repl/).

It is a whole Common Lisp image, Miser compiled to WebAssembly, running in a web worker. The compiler is in there too. You can define functions, macros and classes, and they stay for the next form. Press *Save the image* and they stay after a reload too: the page keeps the whole running Lisp in your browser, about 8 MB, and starts from it next time. Nothing is uploaded. When I publish a new version of the page, an old image stops working, and the page tells you. There is no server behind the page. After the first visit it starts offline, and you can install it like an app.

My favourite part is the debugger. When a form fails, it waits, and its restarts are buttons. Type a value, press `USE-VALUE`, and the form goes on from where it stopped.

Try `(loop)` as well. Lisp can't be interrupted there yet, so the page offers to throw that world away and start another one. If you saved the image before, you get it back as it was when you saved. If not, your definitions are gone, and only your history is still there.

The first visit downloads about 10 MB, mostly the Lisp world. This is alpha: output shows up only when a form finishes, and there is no backtrace. An AI did most of the typing. The code is in [cl-stack-demos](https://github.com/egao1980/cl-stack-demos/tree/main/harness/web-worker-repl).
